# Mascotas de Kiba en vector (SVG)

Las seis mascotas redibujadas en SVG limpio, nítidas a cualquier tamaño (web, vídeo,
impresión). Mismo lienzo y proporciones que los PNG de `packages/dashboard/public/agents/`.

| Archivo | Personaje | Color |
| --- | --- | --- |
| `estrella.svg` | Estrella | `#54aec5` |
| `corazon.svg` | Corazón | `#e695d4` |
| `circulo.svg` | Círculo | `#54c557` |
| `triangulo.svg` | Triángulo | `#e9ea76` |
| `cuadrado.svg` | Cuadrado | `#dc4242` |
| `morado.svg` | Morado | `#7b54c5` |

Tinta de todos los contornos y caras: `#1b1416`.

## Estilo

- Cuerpo: forma limpia con contorno de tinta y esquinas redondeadas. El color va
  desplazado unos píxeles respecto al contorno, como un registro de serigrafía.
- Brazos y piernas: tubos con contorno uniforme e interior **blanco** (se ven bien sobre
  cualquier fondo, a diferencia de los PNG, donde el interior es transparente).
- Caras: trazos de grosor fijo con puntas redondeadas.

## Cómo se hicieron y cómo se editan

- **Cuerpos y caras** están dibujados a mano como geometría en `generar.py` (contorno,
  color, ojos, boca…).
- **Brazos, manos, piernas y pies** salen de la silueta exacta de los PNG originales con
  `extremidades.py`: se toma la forma de cada extremidad, se lleva a la línea media del
  trazo y se suaviza con curvas. Así conservan la pose real sin el borde de crayón. El
  resultado queda en `extremidades.json`; `generar.py` lo usa al montar cada SVG.

Para regenerar (Python 3.12 con `numpy pillow scipy scikit-image resvg-py`):

```sh
python extremidades.py packages/dashboard/public/agents extremidades.json estrella,corazon,circulo,triangulo,cuadrado,morado
python generar.py . extremidades.json
```

Pendiente: las variantes `*-peek` (asomadas) y `morado-sentado` aún no están redibujadas.
