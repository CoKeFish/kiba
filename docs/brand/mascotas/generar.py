"""Redibujo limpio de las mascotas de Kiba en SVG.

Cada personaje se define con geometría simple (lienzo = tamaño del PNG original):
  body   : contorno del cuerpo (path cerrado)
  color  : relleno plano; se desplaza `shift` px (registro de serigrafía)
  limbs  : extremidades -> trazos (tubos) y manchas (manos/pies), dibujados como una
           sola silueta: primero toda la tinta (ancho + 2·T), luego todo el blanco.
  face   : trazos y formas de tinta de la cara.
"""
import json, sys

INK = "#1b1416"
T = 5.5        # medio grosor del contorno
BODY_W = 6     # contorno del cuerpo


def tube(d, w):
    return ("tube", d, w)


def blob(d, ink=False):
    return ("blob", d, ink)


def inkline(d, w=7):
    """Trazo solo de tinta (lazos, detalles), sin interior blanco."""
    return ("inkline", d, w)


def limbs_svg(parts):
    ink, white = [], []
    for p in parts:
        if p[0] == "inkline":
            _, d, w = p
            ink.append(f'<path d="{d}" stroke-width="{w}"/>')
        elif p[0] == "tube":
            _, d, w = p
            ink.append(f'<path d="{d}" stroke-width="{w + 2 * T}"/>')
            white.append(f'<path d="{d}" stroke-width="{w}"/>')
        else:
            _, d, solid = p
            ink.append(f'<path d="{d}" fill="{INK}" stroke-width="{2 * T}"/>')
            if not solid:
                white.append(f'<path d="{d}" fill="#fff" stroke="none"/>')
    return (f'<g fill="none" stroke="{INK}" stroke-linecap="round" stroke-linejoin="round">{"".join(ink)}</g>'
            f'<g fill="none" stroke="#fff" stroke-linecap="round" stroke-linejoin="round">{"".join(white)}</g>')


def face_svg(items):
    out = []
    for it in items:
        kind, d = it[0], it[1]
        if kind == "line":
            w = it[2] if len(it) > 2 else 6
            out.append(f'<path d="{d}" fill="none" stroke="{INK}" stroke-width="{w}" stroke-linecap="round" stroke-linejoin="round"/>')
        else:  # "fill"
            out.append(f'<path d="{d}" fill="{INK}"/>')
    return "".join(out)


AUTO = {}  # extremidades extraídas de los PNG (autolimbs.py), por mascota


def svg(c, name=None):
    w, h = c["size"]
    if c.get("auto_limbs") and name in AUTO:
        auto = AUTO[name]
        c = dict(c, back=[blob(d) for d in auto["blobs"]] + c.get("back_extra", []),
                 front=[inkline(d, 6) for d in auto["lines"]] + c.get("front", []))
    sx, sy = c.get("shift", (-5, -3))
    back = limbs_svg(c.get("back", []))
    front = limbs_svg(c.get("front", []))
    body = c["body"]
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}">'
        f'<title>{c["title"]}</title>'
        f"{back}"
        f'<path d="{body}" fill="#fff"/>'
        f'<path d="{body}" fill="{c["color"]}" transform="translate({sx} {sy})"/>'
        f'<path d="{body}" fill="none" stroke="{INK}" stroke-width="{c.get('body_w', BODY_W)}" stroke-linejoin="round"/>'
        f"{face_svg(c['face'])}"
        f"{front}"
        "</svg>"
    )


# ── Personajes ────────────────────────────────────────────────────────────────

def hand(cx, cy, r, fingers, fw=9):
    """Palma redonda + dedos (cada dedo: punto final relativo a la palma)."""
    parts = [blob(f"M{cx - r},{cy}a{r},{r} 0 1,0 {2 * r},0a{r},{r} 0 1,0 {-2 * r},0z")]
    for dx, dy in fingers:
        parts.append(tube(f"M{cx},{cy}L{cx + dx},{cy + dy}", fw))
    return parts


def cloud(points, bulge=0.62):
    """Contorno de nube: un arco hacia fuera entre cada par de puntos consecutivos."""
    import math
    d = f"M{points[0][0]},{points[0][1]}"
    for (x1, y1), (x2, y2) in zip(points, points[1:] + points[:1]):
        r = math.hypot(x2 - x1, y2 - y1) * bulge
        d += f" A{r:.1f},{r:.1f} 0 0,1 {x2},{y2}"
    return d + " Z"


def glove(cx, cy, r, angle, thumb_side=1):
    """Mano tipo guante: 3 dedos redondeados hacia `angle` (grados) y un pulgar al lado."""
    import math
    a = math.radians(angle)
    pts = []
    # contorno: dedos (lóbulos) en un abanico de ±40° alrededor de la dirección
    for k, da in enumerate((-48, -16, 16, 48)):
        t = a + math.radians(da)
        rr = r * (1.55 if k in (1, 2) else 1.35)
        pts.append((round(cx + rr * math.cos(t)), round(cy + rr * math.sin(t))))
    for da in (110, 180, 250):
        t = a + math.radians(da)
        pts.append((round(cx + r * 0.9 * math.cos(t)), round(cy + r * 0.9 * math.sin(t))))
    parts = [blob(cloud(pts, bulge=0.58))]
    t = a + math.radians(85 * thumb_side)
    parts.append(tube(f"M{cx},{cy}L{round(cx + r * 1.5 * math.cos(t))},{round(cy + r * 1.5 * math.sin(t))}", r * 0.75))
    return parts


C = {}

C["estrella"] = dict(
    auto_limbs=True,
    title="Estrella", size=(520, 420), color="#54aec5", shift=(-6, -3),
    body="M218,16 L194,127 L46,121 L130,177 L14,223 L119,243 L69,386 L207,272 L248,355 "
         "L284,289 L412,332 L327,218 L424,110 L296,147 Z",
    back=[
        tube("M300,222 C350,224 392,216 420,206", 13),
        *hand(438, 202, 16, [(-10, -18), (6, -24), (20, -12), (18, 10)], fw=12),
        tube("M112,246 C78,262 58,300 50,338", 13),
        *hand(46, 356, 16, [(-16, 6), (-10, 20), (4, 22), (18, 8)], fw=12),
    ],
    face=[
        ("fill", "M208,170 a6,7.5 0 1,0 0.1,0z"),
        ("fill", "M262,166 a6,7.5 0 1,0 0.1,0z"),
        ("fill", "M235,185 a6,6 0 1,0 0.1,0z"),
        ("line", "M207,202 C218,220 250,220 260,196", 6),
        ("line", "M223,124 C222,137 238,138 238,124", 5),
    ],
)

C["corazon"] = dict(
    auto_limbs=True,
    title="Corazón", size=(382, 420), color="#e695d4", shift=(-3, -2), body_w=11,
    # base ancha y casi plana, lados que bajan casi rectos, hundido marcado arriba
    body="M192,92 C172,58 146,36 102,37 C56,38 22,66 21,116 C20,152 40,192 72,222 "
         "C92,240 104,254 124,258 C144,261 170,261 196,261 C230,261 256,259 276,252 "
         "C298,240 316,218 336,192 C354,166 362,144 362,112 C362,62 332,34 286,35 C240,36 210,60 192,92 Z",
    back=[
        # brazos: un bucle caído a cada lado que nace del borde exterior de la pierna;
        # el borde de arriba se comba hacia abajo en el medio
        blob("M154,266 C134,276 114,284 98,283 C78,282 60,268 42,263 C28,261 24,280 32,293 "
             "C42,307 62,315 90,315 C116,315 142,302 166,286 Z"),
        blob("M208,266 C226,277 246,284 266,282 C286,280 300,266 315,265 C328,266 328,286 320,299 "
             "C310,314 288,323 262,321 C242,319 228,309 219,300 Z"),
        # piernas: figura "/|\" — cada pierna va de su borde exterior inclinado a una línea
        # central compartida; los pies salen hacia fuera desde el talón común
        blob("M166,264 L191,264 L191,374 C184,384 164,388 146,385 C131,382 126,372 134,366 "
             "C142,360 152,356 155,348 C158,320 162,292 166,264 Z"),
        blob("M191,264 L202,264 C212,292 224,324 232,352 C239,358 248,360 253,366 "
             "C259,376 253,388 238,390 C220,392 200,386 191,374 Z"),
    ],
    front=[inkline("M191,268 L191,374", 7)],
    face=[
        ("fill", "M118,148 C116,134 132,126 148,129 C156,140 155,157 147,163 C132,167 120,161 118,148 Z"),
        ("line", "M76,166 C96,151 116,140 142,136", 8),
        ("fill", "M220,140 C220,126 237,121 254,126 C255,141 249,153 238,155 C227,156 220,150 220,140 Z"),
        ("line", "M250,128 C266,125 280,127 289,133", 8),
        ("line", "M178,160 C178,173 202,173 202,160", 7),
        ("line", "M162,193 C167,226 222,226 226,191", 7.5),
    ],
)

C["circulo"] = dict(
    auto_limbs=True,
    title="Círculo", size=(365, 420), color="#54c557", shift=(-6, -3),
    body="M148,11 A127,127 0 1,1 147.9,11 Z",
    back=[
        tube("M262,180 C280,190 292,198 304,206", 10),
        *hand(322, 208, 13, [(18, -10), (20, 6), (12, 18), (-2, -18)], fw=12),
        tube("M84,244 C70,258 58,270 48,282", 10),
        *hand(42, 298, 13, [(-18, 4), (-12, 18), (2, 20), (16, -4)], fw=12),
        # pierna izquierda: baja en diagonal, pie hacia la izquierda
        blob("M132,260 C128,298 110,328 74,352 C60,360 54,366 58,372 C66,388 96,398 128,400 "
             "C150,402 166,398 168,388 C168,376 156,368 144,362 C136,356 134,348 138,332 C144,306 154,282 162,262 Z"),
        # pierna derecha: hacia atrás, pie levantado con suela negra
        blob("M204,256 C214,292 236,330 270,366 C284,380 298,384 308,380 C326,372 340,346 340,318 "
             "C338,302 328,296 316,298 C300,300 286,298 274,290 C256,276 240,262 226,250 Z"),
    ],
    front=[
        blob("M318,297 C332,298 341,310 340,326 C338,348 326,368 310,379 C322,356 326,324 318,297 Z", ink=True),
    ],
    face=[
        ("line", "M126,66 C126,75 139,75 140,65 C141,56 132,56 133,63 C134,72 150,69 154,47", 5),
        ("line", "M86,126 C90,152 128,154 135,114", 6),
        ("line", "M165,107 C171,135 205,140 209,95", 6),
        ("line", "M158,136 a8.5,8.5 0 1,0 0.1,0z", 5.5),
        ("line", "M94,170 C122,218 204,218 236,141", 6.5),
    ],
)

C["triangulo"] = dict(
    auto_limbs=True,
    title="Triángulo", size=(415, 420), color="#e9ea76", shift=(-4, -2),
    body="M192,18 L346,248 L54,258 Z",
    back=[
        tube("M104,184 C82,164 70,128 86,96", 15),
        *hand(90, 82, 15, [(-20, -6), (-8, -26), (12, -24), (18, 14)]),
        tube("M290,162 C316,140 330,110 332,80", 15),
        *hand(332, 64, 15, [(-16, -14), (-2, -30), (18, -18), (22, 8)]),
        tube("M102,192 C42,222 6,288 40,322 C70,350 140,346 186,342", 24),
        blob("M178,296 C192,286 212,292 212,312 L210,372 C210,392 186,392 184,374 Z"),
        tube("M296,168 C360,166 398,232 384,282 C372,324 330,352 298,366", 24),
        blob("M238,306 C250,292 268,296 272,316 L272,378 C272,402 244,402 240,382 Z"),
    ],
    face=[
        ("line", "M183,104 C183,118 197,118 197,104", 5.5),
        ("fill", "M167,142 a18,18 0 1,0 0.1,0z"),
        ("fill", "M222,138 a18,18 0 1,0 0.1,0z"),
        ("line", "M196,174 a8,8 0 1,0 0.1,0z", 5.5),
        ("line", "M162,184 C178,214 218,212 235,182", 6),
    ],
)

C["cuadrado"] = dict(
    auto_limbs=True,
    title="Cuadrado", size=(274, 420), color="#dc4242", shift=(-4, 2),
    body="M56,52 L244,48 L248,238 L48,234 Z",
    back=[
        tube("M64,236 C60,252 58,262 56,272", 8),
        *hand(52, 280, 9, [(-14, 2), (-10, 14), (2, 16), (12, 8)], fw=6),
        tube("M180,238 C196,250 206,256 216,262", 8),
        *hand(224, 266, 9, [(10, -10), (16, 2), (10, 12), (-2, 14)], fw=6),
        tube("M118,238 C116,280 112,310 104,340", 30),
        blob("M84,346 C82,326 112,318 132,326 C146,334 144,362 126,372 C106,380 86,368 84,346 Z"),
        tube("M150,238 C150,270 152,290 162,310 C176,330 196,338 206,340", 30),
        blob("M172,348 C168,328 196,318 214,326 C232,336 226,360 206,364 C186,368 174,362 172,348 Z"),
    ],
    face=[
        ("line", "M108,153 a18,21 0 1,0 0.1,0z", 5),
        ("fill", "M108,153 A18,21 0 0,0 108,195 Z"),
        ("line", "M184,155 a18,21 0 1,0 0.1,0z", 5),
        ("fill", "M184,155 A18,21 0 0,0 184,197 Z"),
        ("fill", "M139,181 a4.5,4.5 0 1,0 0.1,0z"),
        ("line", "M124,198 C130,216 155,216 160,198", 5.5),
    ],
)

C["morado"] = dict(
    auto_limbs=True,
    title="Morado", size=(382, 420), color="#7b54c5", shift=(-8, -4),
    body=cloud([(204, 290), (130, 266), (92, 200), (98, 124), (152, 60), (226, 48), (290, 78),
                (316, 150), (290, 236)], bulge=0.56),
    back=[
        tube("M140,276 C134,300 124,330 116,350", 10),
        blob("M48,374 C48,356 82,350 112,350 C140,350 152,366 148,386 C140,402 104,404 76,400 C56,396 48,388 48,374 Z"),
        tube("M256,256 C266,290 278,316 290,340", 10),
        blob("M250,362 C256,344 286,336 318,338 C344,340 356,356 350,374 C340,394 300,398 274,394 C256,390 248,378 250,362 Z"),
        blob("M96,240 C88,262 80,288 82,300 C88,306 98,296 104,280 C110,262 112,250 112,244 Z"),
        blob("M290,240 C300,262 306,288 304,302 C296,308 288,296 284,280 C278,262 276,250 276,244 Z"),
    ],
    face=[
        ("line", "M128,157 C170,151 236,145 290,138", 6),
        ("fill", "M128,157 C134,184 184,186 196,152 Z"),
        ("fill", "M210,149 C218,176 274,174 290,138 Z"),
        ("line", "M214,156 C224,160 228,168 228,176", 4),
        ("line", "M112,172 C160,222 262,216 300,156", 7),
    ],
)

if __name__ == "__main__":
    out = sys.argv[1]
    heads = "--cabezas" in sys.argv
    args = [x for x in sys.argv[2:] if not x.startswith("--")]
    if args:
        AUTO.update(json.load(open(args[0], encoding="utf-8")))
    for name, c in C.items():
        if heads:
            c = dict(c, back=[], front=[], auto_limbs=False)
        open(f"{out}/{name}.svg", "w", encoding="utf-8").write(svg(c, name))
    print("ok", list(C))
