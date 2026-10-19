"""Extremidades limpias a partir de la silueta del PNG original.

Para cada mascota:
  1. silueta completa = tinta + relleno, con los huecos rellenos (interior de brazos/piernas);
  2. cuerpo = relleno de color ensanchado (cubre su contorno y el desplazamiento);
  3. extremidades = silueta − cuerpo, por componentes; cada una se prolonga un poco bajo el
     cuerpo (se dibuja detrás) y se contrae ~3 px para quedar en la línea media del trazo;
  4. contorno → polígono simplificado → curvas Catmull-Rom (sin el temblor del crayón).
Salida: JSON {mascota: [path, ...]} con caminos cerrados en coordenadas del PNG.
"""
import json, sys
import numpy as np
from PIL import Image
from scipy import ndimage as ndi
from skimage import measure

SRC, OUT = sys.argv[1], sys.argv[2]
DEBUG = "--debug" in sys.argv
POCKET = 0.28
NAMES = sys.argv[3].split(",")


def disk(r):
    y, x = np.ogrid[-r:r + 1, -r:r + 1]
    return x * x + y * y <= r * r


def catmull(pts):
    """Polígono cerrado → path de cúbicas Catmull-Rom (tensión 0.5)."""
    n = len(pts)
    d = f"M{pts[0][0]:.1f},{pts[0][1]:.1f}"
    for i in range(n):
        p0, p1, p2, p3 = pts[i - 1], pts[i], pts[(i + 1) % n], pts[(i + 2) % n]
        c1 = (p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6)
        c2 = (p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6)
        d += f" C{c1[0]:.1f},{c1[1]:.1f} {c2[0]:.1f},{c2[1]:.1f} {p2[0]:.1f},{p2[1]:.1f}"
    return d + " Z"


def my_body_mask(name, shape):
    """Máscara del cuerpo REDIBUJADO (relleno + contorno), para unir bien las extremidades."""
    import io, resvg_py, importlib.util
    spec = importlib.util.spec_from_file_location("gen", __import__("os").path.join(__import__("os").path.dirname(__file__), "generar.py"))
    gen = importlib.util.module_from_spec(spec); spec.loader.exec_module(gen)
    c = gen.C[name]; w, h = c["size"]
    bw = c.get("body_w", gen.BODY_W)
    svg = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}">'
           f'<path d="{c["body"]}" fill="#000" stroke="#000" stroke-width="{bw}" stroke-linejoin="round"/></svg>')
    im = Image.open(io.BytesIO(bytes(resvg_py.svg_to_bytes(svg_string=svg)))).convert("RGBA")
    return np.array(im)[..., 3] > 100


def polylines(skel, min_len=10):
    """Esqueleto → polilíneas, recorriendo desde los extremos."""
    from skimage.morphology import skeletonize
    sk = skeletonize(skel)
    pts = set(zip(*np.nonzero(sk)))
    nb = lambda p: [(p[0] + dy, p[1] + dx) for dy in (-1, 0, 1) for dx in (-1, 0, 1) if (dy or dx) and (p[0] + dy, p[1] + dx) in pts]
    lines, seen = [], set()
    ends = [p for p in pts if len(nb(p)) == 1]
    for start in ends + list(pts):
        if start in seen:
            continue
        line, cur = [start], start
        seen.add(start)
        while True:
            nxt = [q for q in nb(cur) if q not in seen]
            if not nxt:
                break
            cur = nxt[0]; seen.add(cur); line.append(cur)
        if len(line) >= min_len:
            lines.append(np.array([(x, y) for y, x in line], float))
    return lines


def open_path(poly):
    d = f"M{poly[0][0]:.1f},{poly[0][1]:.1f}"
    for i in range(1, len(poly)):
        p0 = poly[max(i - 2, 0)]; p1 = poly[i - 1]; p2 = poly[i]; p3 = poly[min(i + 1, len(poly) - 1)]
        c1 = (p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6)
        c2 = (p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6)
        d += f" C{c1[0]:.1f},{c1[1]:.1f} {c2[0]:.1f},{c2[1]:.1f} {p2[0]:.1f},{p2[1]:.1f}"
    return d


def limbs(name, eps=2.0, min_area=260):
    a = np.array(Image.open(f"{SRC}/{name}.png").convert("RGBA")).astype(int)
    op = a[..., 3] >= 128
    rgb = a[..., :3]
    sat = rgb.max(2) - rgb.min(2)
    lum = rgb.mean(2)
    ink = op & (lum < 110) & (sat < 90)
    fill = op & (sat > 60) & (lum >= 60)
    fill = ndi.binary_opening(fill, disk(2))
    lab, n = ndi.label(fill)
    big = lab == (np.bincount(lab.ravel())[1:].argmax() + 1)
    body = ndi.binary_fill_holes(big)
    mine = my_body_mask(name, body.shape)
    # cerrar cortes pequeños del trazo para que los contornos de las extremidades cierren
    inkc = ndi.binary_closing(ink, disk(2))
    base = inkc | body
    filled = ndi.binary_fill_holes(base)
    # descartar "bolsillos": huecos que tocan el cuerpo a lo largo de un borde largo
    holes = filled & ~base
    hl, hn = ndi.label(holes)
    near_body = ndi.binary_dilation(body, disk(9))
    for k in range(1, hn + 1):
        h = hl == k
        ring = ndi.binary_dilation(h, disk(2)) & ~h
        contact = (ring & near_body).sum() / max(ring.sum(), 1)
        if DEBUG:
            ys, xs = np.nonzero(h)
            print(f"  {name} hueco area={h.sum():5d} contacto={contact:.2f} centro=({xs.mean():.0f},{ys.mean():.0f})")
        if contact > POCKET:
            filled &= ~h
    sil = filled
    # extremidades = silueta fuera del cuerpo redibujado (y del original, por si difieren)
    mine_m = ndi.binary_dilation(mine, disk(5))
    outside = ~(mine_m | ndi.binary_dilation(body, disk(7)))
    rest = ndi.binary_opening(sil & outside, disk(2))
    lab, n = ndi.label(rest)
    paths, lines = [], []
    for k in range(1, n + 1):
        comp = lab == k
        if comp.sum() < min_area:
            continue
        # restos del contorno original pegados al cuerpo: no se alejan de él
        if (comp & ndi.binary_dilation(mine, disk(12))).sum() / comp.sum() > 0.6:
            continue
        # prolongar bajo el cuerpo redibujado (oculto detrás) solo cerca de la unión
        ext = comp | (ndi.binary_dilation(comp, disk(10)) & mine_m)
        ext = ndi.binary_opening(ext, disk(3)) | comp
        ext = ndi.binary_fill_holes(ext)
        mid = ndi.binary_erosion(ext, disk(3)) | (ext & mine)
        cs = measure.find_contours(np.pad(mid, 1).astype(float), 0.5)
        if not cs:
            continue
        c = max(cs, key=len)[:, ::-1] - 1
        poly = measure.approximate_polygon(c, eps)[:-1]
        if len(poly) < 4:
            continue
        paths.append(catmull([tuple(p) for p in poly]))
        # líneas de tinta DENTRO de la extremidad (separación de piernas, dedos…)
        inner = ink & ndi.binary_erosion(ext, disk(6)) & ~mine
        inner = ndi.binary_opening(inner, disk(1))
        for ln in polylines(inner, min_len=32):
            q = measure.approximate_polygon(ln, 1.8)
            if len(q) >= 2:
                lines.append(open_path(q))
    return {"blobs": paths, "lines": lines}


out = {n: limbs(n) for n in NAMES}
json.dump(out, open(OUT, "w"))
print({k: (len(v["blobs"]), len(v["lines"])) for k, v in out.items()})
