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

## Cómo se editan

No se tocan los SVG a mano: se generan desde `generar.py`, donde cada personaje es
geometría simple (contorno, extremidades, cara). Para cambiar un color, un grosor o una
expresión, se edita ahí y se regenera:

```sh
python generar.py docs/brand/mascotas
```

Pendiente: las variantes `*-peek` (asomadas) y `morado-sentado` aún no están redibujadas.
