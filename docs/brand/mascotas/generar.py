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


def limbs_svg(parts):
    ink, white = [], []
    for p in parts:
        if p[0] == "tube":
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


def svg(c):
    w, h = c["size"]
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
        f'<path d="{body}" fill="none" stroke="{INK}" stroke-width="{BODY_W}" stroke-linejoin="round"/>'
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


C = {}

C["estrella"] = dict(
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
    title="Corazón", size=(382, 420), color="#e695d4", shift=(-4, -3),
    body="M190,94 C170,58 140,38 100,40 C52,42 22,78 22,126 C22,182 64,238 124,255 "
         "C158,263 228,263 262,253 C320,234 356,176 356,116 C356,70 328,40 284,40 C240,40 208,62 190,94 Z",
    back=[
        tube("M184,266 C146,272 84,256 54,266 C30,276 40,308 74,312 C114,316 154,290 184,272", 9),
        tube("M196,266 C234,272 294,262 316,272 C336,282 324,314 288,318 C248,322 212,294 196,272", 9),
        tube("M178,266 C172,300 166,340 160,368", 12),
        blob("M160,362 C140,364 126,372 134,382 C150,388 186,386 196,378 C196,368 182,362 160,362 Z"),
        tube("M200,266 C206,300 214,340 222,368", 12),
        blob("M222,362 C244,364 258,372 250,382 C234,388 198,386 190,378 C190,368 204,362 222,362 Z"),
    ],
    face=[
        ("fill", "M120,150 C118,136 134,129 148,132 C154,142 152,156 146,161 C132,164 121,160 120,150 Z"),
        ("line", "M77,164 C96,150 116,140 140,138", 7),
        ("fill", "M222,141 C222,128 238,124 253,128 C253,141 248,151 238,153 C228,154 222,149 222,141 Z"),
        ("line", "M250,130 C265,127 279,129 288,134", 7),
        ("line", "M178,160 C178,173 202,173 202,160", 6),
        ("line", "M162,192 C166,224 222,224 225,190", 6.5),
    ],
)

C["circulo"] = dict(
    title="Círculo", size=(365, 420), color="#54c557", shift=(-6, -3),
    body="M148,11 A127,127 0 1,1 147.9,11 Z",
    back=[
        tube("M262,176 C282,186 298,198 314,206", 12),
        *hand(328, 207, 14, [(10, -18), (22, -4), (16, 14), (-4, 20)]),
        tube("M74,246 C62,262 52,276 44,290", 12),
        *hand(40, 300, 14, [(-20, -6), (-16, 14), (-2, 22), (14, 16)]),
        tube("M112,262 C106,300 104,330 110,360", 44),
        blob("M70,368 C70,350 110,346 140,352 C164,356 170,384 150,394 C120,404 72,392 70,368 Z"),
        tube("M216,252 C232,290 262,322 288,344", 44),
        blob("M262,372 C246,352 270,330 300,322 C322,316 342,330 334,350 C326,372 284,388 262,372 Z"),
        blob("M318,318 C334,316 344,330 336,350 C330,366 318,374 306,376 C318,360 326,336 318,318 Z", ink=True),
    ],
    face=[
        ("line", "M126,62 C128,72 142,70 142,60 C142,52 150,44 156,42", 5),
        ("line", "M84,125 C88,150 126,154 134,113", 6),
        ("line", "M164,106 C170,134 204,140 208,94", 6),
        ("line", "M158,136 a8.5,8.5 0 1,0 0.1,0z", 5.5),
        ("line", "M92,168 C120,214 200,216 232,140", 6.5),
    ],
)

C["triangulo"] = dict(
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
    for name, c in C.items():
        open(f"{out}/{name}.svg", "w", encoding="utf-8").write(svg(c))
    print("ok", list(C))
