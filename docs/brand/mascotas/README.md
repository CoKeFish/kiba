# Mascotas de Kiba en vector (SVG): cabezas

Cuerpo y cara de las seis mascotas, redibujados en SVG limpio (1–2 KB cada uno),
nítidos a cualquier tamaño. El lienzo está recortado al contenido para usarlas como icono.

| Archivo | Personaje | Color |
| --- | --- | --- |
| `estrella.svg` | Estrella | `#54aec5` |
| `corazon.svg` | Corazón | `#e695d4` |
| `circulo.svg` | Círculo | `#54c557` |
| `triangulo.svg` | Triángulo | `#e9ea76` |
| `cuadrado.svg` | Cuadrado | `#dc4242` |
| `morado.svg` | Morado | `#7b54c5` |

Tinta de contornos y caras: `#1b1416`. El color va desplazado unos píxeles respecto al
contorno, como un registro de serigrafía.

Solo cabezas: los brazos y piernas no se vectorizaron (los intentos automáticos y a mano no
dieron un resultado usable). Para la mascota completa siguen los PNG de
`packages/dashboard/public/agents/`.

## Cómo se editan

Se generan desde `generar.py`, donde cada personaje es geometría simple (contorno, color,
ojos, boca). Para cambiar un color, un grosor o una expresión se edita ahí y se regeneran
(Python 3 con `resvg-py`, `numpy` y `pillow` para el recorte):

```sh
python generar.py . --cabezas
```
