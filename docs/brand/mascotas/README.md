# Mascotas de Kiba en vector (SVG)

Versiones vectoriales de las mascotas de `packages/dashboard/public/agents/*.png`, para
usarlas a cualquier tamaño (web, vídeo, impresión). Mismo nombre que el PNG de origen.

| Personaje | Archivos |
| --- | --- |
| Estrella (azul) | `estrella.svg`, `star.svg` |
| Corazón (rosa) | `corazon.svg`, `heart.svg`, `heart-peek.svg` |
| Círculo (verde) | `circulo.svg`, `circulo-peek.svg` |
| Triángulo (amarillo) | `triangulo.svg`, `triangle.svg` |
| Cuadrado (rojo) | `cuadrado.svg`, `cuadrado-peek.svg` |
| Morado | `morado.svg`, `morado-sentado.svg`, `blob.svg` |

`square.png` no se vectorizó: no tiene transparencia (fondo negro).

## Cómo se hicieron

Trazado automático, no redibujado a mano:

1. Cada PNG se lleva a 420 px de alto y se reduce a su paleta exacta (tinta, relleno y,
   si lo tiene, blanco), sin antialiasing.
2. Se traza a color con [vtracer](https://github.com/visioncortex/vtracer) a 3× de resolución.
3. Se optimiza con `svgo --multipass --precision 1`.

La silueta coincide con el PNG entre el 97 y el 99 %. Como los PNG, el interior de brazos
y piernas es transparente (toma el color del fondo).

Para regenerarlas (Python 3.12 con `vtracer resvg-py numpy pillow`; en Windows, vtracer
falla, usar Linux/Docker):

```sh
python -I vectorize.py packages/dashboard/public/agents salida/
npx svgo@3.3.2 --multipass --precision 1 -f salida -o docs/brand/mascotas
```
