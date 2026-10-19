"""Vectoriza las mascotas: paleta exacta (tinta/relleno/blanco) -> vtracer -> SVG.
Uso: python -I vectorize.py <dir_png> <dir_out>"""
import sys, glob, os, io, numpy as np, vtracer, resvg_py
from PIL import Image

SRC, OUT = sys.argv[1], sys.argv[2]
SKIP = {"square.png"}  # sin transparencia (fondo negro)
SCALE = 3              # trazar a mayor resolución da curvas más suaves
TARGET_H = 420         # todas a la misma altura base: la textura de los PNG grandes no infla el SVG

def palette(px):
    """Tinta, relleno dominante y (si hay) blanco, a partir de los píxeles opacos."""
    rgb = px[:, :3].astype(int)
    lum = rgb.mean(1)
    sat = rgb.max(1) - rgb.min(1)
    ink = np.median(rgb[lum < 50], axis=0) if (lum < 50).any() else np.array([20, 18, 30])
    fill_mask = (sat > 60)
    fill = np.median(rgb[fill_mask], axis=0)
    cols = [ink, fill]
    white_mask = (lum > 215) & (sat < 30)
    if white_mask.mean() > 0.01:
        cols.append(np.array([255, 255, 255]))
    return np.array(cols)

def process(path):
    im = Image.open(path).convert("RGBA")
    if im.height > TARGET_H:
        im = im.resize((round(im.width * TARGET_H / im.height), TARGET_H), Image.LANCZOS)
    w, h = im.size
    big = im.resize((w * SCALE, h * SCALE), Image.LANCZOS)
    a = np.array(big)
    alpha = a[..., 3]
    opaque = alpha >= 128
    pal = palette(a[opaque])
    rgb = a[..., :3].astype(int)
    d = ((rgb[:, :, None, :] - pal[None, None, :, :]) ** 2).sum(-1)
    idx = d.argmin(-1)
    q = np.zeros_like(a)
    q[..., :3] = pal[idx].astype(np.uint8)
    q[..., 3] = np.where(opaque, 255, 0)
    q[~opaque, :3] = 0
    qim = Image.fromarray(q, "RGBA")
    buf = io.BytesIO(); qim.save(buf, "PNG")
    svg = vtracer.convert_raw_image_to_svg(
        buf.getvalue(), img_format="png", colormode="color", hierarchical="stacked",
        mode="spline", filter_speckle=6 * SCALE, color_precision=8, layer_difference=16,
        corner_threshold=60, length_threshold=4.0, max_iterations=10,
        splice_threshold=45, path_precision=0)
    # viewBox al tamaño original para que el SVG se use como el PNG
    svg = svg.replace(f'width="{w*SCALE}" height="{h*SCALE}"',
                      f'viewBox="0 0 {w*SCALE} {h*SCALE}" width="{w}" height="{h}"', 1)
    return im, svg, pal

def iou(orig, svg_png):
    a = np.array(orig.convert("RGBA"))[..., 3] >= 128
    b = np.array(svg_png.convert("RGBA").resize(orig.size))[..., 3] >= 128
    return (a & b).sum() / max((a | b).sum(), 1)

os.makedirs(OUT, exist_ok=True)
for f in sorted(glob.glob(os.path.join(SRC, "*.png"))):
    name = os.path.basename(f)
    if name in SKIP:
        continue
    im, svg, pal = process(f)
    out = os.path.join(OUT, name.replace(".png", ".svg"))
    open(out, "w", encoding="utf-8").write(svg)
    png = Image.open(io.BytesIO(bytes(resvg_py.svg_to_bytes(svg_string=svg))))
    png.save(os.path.join(OUT, name.replace(".png", ".render.png")))
    print(f"{name:22s} {os.path.getsize(f)//1024:4d} KB png -> {len(svg.encode())//1024:4d} KB svg  "
          f"paths={svg.count('<path')}  silueta IoU={iou(im, png):.3f}  paleta={[tuple(map(int,c)) for c in pal]}")
