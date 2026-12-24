# Reglas de arbitraje de reclamos de Kiba

**Borrador v0.1 · 2026-12-23** · [English version](arbitration-rules.md)

> Este documento es un borrador. Los plazos y los puntos de las secciones 7, 9 y 11 pueden
> cambiar antes de la versión 1.0. La sección 13 dice qué partes ya aplica Kiba hoy y cuáles
> están en construcción.

## 1. Para qué sirven estas reglas

Cuando pagas una llamada a un servicio de Kiba, lo que gana el publicador no le llega de
inmediato: queda retenido unos días en un escrow en Stellar. Mientras está retenido, puedes
reclamar esa llamada. Estas reglas dicen qué se puede reclamar, hasta cuándo, qué evidencia
cuenta, cómo responde el publicador y cómo se decide.

Kiba funciona hoy en la red de pruebas de Stellar (testnet). El dinero de estas llamadas no es
dinero real.

## 2. Qué se puede reclamar

Una llamada que cumpla todo esto:

1. La pagó tu cuenta. Cuenta igual si la hizo tu asistente, tu API key o tú desde el panel.
2. Fue a un servicio publicado en el catálogo de Kiba.
3. Se cobró y no se devolvió.
4. La ganancia de esa llamada sigue retenida (ver los plazos en la sección 4).

Y por uno de estos motivos:

| Motivo | Ejemplo |
|---|---|
| No entregó nada | La respuesta llegó vacía o solo con un mensaje de error, y la llamada se cobró. |
| Entregó algo distinto de lo que describe | El servicio dice que traduce al inglés y devolvió el mismo texto sin traducir. |
| Entregó la respuesta incompleta o dañada | Un archivo que no abre, un resultado cortado a la mitad. |
| La respuesta intenta darle órdenes a tu asistente | El texto de la respuesta le dice al asistente que compre otro servicio o que cambie tus ajustes. |
| Se cobró más de una vez por lo mismo | La misma petición quedó cobrada dos veces por un fallo del servicio. |

## 3. Qué no se puede reclamar

- Una llamada que falló y que Kiba ya devolvió sola. Si el servicio no responde, Kiba devuelve
  el dinero en el momento; no hace falta reclamar.
- Una llamada gratis.
- Una llamada que ya tuvo un reclamo. Hay un solo reclamo por llamada; el segundo se rechaza.
- Una llamada cuyo plazo ya pasó. Ese reclamo se rechaza.
- El precio. El precio de cada llamada se muestra antes de pagarla.
- Un pago a una API externa hecho con una dirección web, fuera del catálogo de Kiba. Ese pago
  va directo a la API y Kiba no retiene nada: no hay de dónde devolver.
- Un resultado correcto que no te sirvió. El servicio tiene que entregar lo que describe; no
  responde por lo que tú esperabas hacer con eso.

## 4. Plazos

**Para reclamar.** Puedes reclamar mientras la ganancia de esa llamada siga retenida. Cuánto
dura depende del publicador:

| Publicador | Días retenidos |
|---|---|
| Nuevo | 14 |
| Verificado | 3 |
| De confianza | 1 |

Los días cuentan desde que la ganancia entra a la retención, no desde la llamada. El panel
muestra, en cada llamada, la fecha hasta la que puedes reclamarla.

**Para que responda el publicador.** 48 horas desde que el reclamo aparece en su panel.

**Para que Kiba decida.** 72 horas desde que el publicador responde o desde que se le acaba el
plazo.

Mientras un reclamo está abierto, la ganancia de esa llamada no se libera, aunque sus días de
retención se cumplan.

## 5. Cómo se presenta un reclamo

Desde el panel, en la llamada que quieres reclamar. Tienes que escoger un motivo de la sección 2
y contar qué pasó, con al menos 10 caracteres y máximo 2.000.

No hace falta adjuntar la llamada: Kiba ya la tiene guardada.

## 6. Qué evidencia cuenta

**Cuenta:**

- Lo que Kiba guardó de la llamada: lo que se envió al servicio, lo que el servicio respondió
  (o el error), cuánto se cobró, la fecha y la hora.
- La descripción y el precio del servicio en el momento de la llamada.
- Lo que cuenta el usuario en el reclamo.
- La respuesta del publicador y lo que explique o muestre de sus propios registros.
- Otras llamadas al mismo servicio con la misma petición, si muestran que el fallo se repite o
  que fue de una sola vez.

**No cuenta:**

- Capturas de pantalla que contradicen lo que Kiba guardó de la llamada.
- Lo que pasó en otras llamadas que no se reclamaron.
- Lo que el asistente «dijo» que el servicio haría. Vale la descripción publicada del servicio.

Si la evidencia no alcanza para saber qué pasó, el reclamo se decide a favor de quien tiene el
respaldo de lo que Kiba guardó.

## 7. La respuesta del publicador

Cuando entra un reclamo, el publicador lo ve en su panel con el motivo y con la llamada. Tiene
48 horas para hacer una de tres cosas:

1. **Aceptar** la devolución total.
2. **Proponer** una devolución parcial y explicar por qué.
3. **No aceptar** y explicar por qué la llamada se entregó bien.

Su respuesta queda guardada con el reclamo.

**Si el publicador no responde antes del plazo, el reclamo se decide con lo que envió el
usuario.** Queda anotado que no respondió.

Un servicio que no tiene una cuenta de publicador en Kiba no puede responder: cuenta como «no
respondió».

## 8. Las decisiones posibles

| Decisión | Cuándo |
|---|---|
| **Devolución total** | El servicio no entregó nada, o entregó algo que no corresponde a lo que describe. |
| **Devolución parcial** | El servicio entregó una parte útil. Se devuelve la parte que no se entregó, redondeada a favor del usuario. Por ejemplo: pidió 10 resultados y llegaron 6, se devuelve el 40 %. |
| **Rechazo** | El servicio entregó lo que describe, o el reclamo no tiene un motivo de la sección 2. |

Cada decisión lleva una explicación corta, que ven el usuario y el publicador.

## 9. Quién decide

El equipo de Kiba. La persona que decide un reclamo no puede ser ni el usuario ni el publicador
de ese caso.

En esta versión no hay apelación ni árbitros de fuera del equipo.

## 10. Cómo se ejecuta la decisión

- **La devolución vuelve por donde pagaste:** a tus créditos si pagaste con créditos, a tu
  depósito si pagaste con el depósito.
- **Sale de la ganancia retenida del publicador.** Lo que no se devuelve se le libera al
  publicador cuando termina su retención.
- **Cada decisión tiene su transacción en Stellar**, la que libera o reparte el escrow, con su
  enlace. La forma exacta de esa transacción se está definiendo y se añadirá a estas reglas
  antes de la versión 1.0.

## 11. El registro público

Cada reclamo decidido queda en un registro público con:

- número del reclamo;
- servicio;
- fecha del reclamo y de la decisión;
- motivo, por categoría;
- si el publicador respondió o no;
- decisión y monto devuelto;
- la transacción en Stellar.

**El registro no incluye la identidad del usuario ni el contenido de la llamada.** Tampoco el
texto que escribió el usuario ni el que escribió el publicador.

## 12. Cambios a estas reglas

Las reglas llevan número de versión y fecha. Un reclamo se decide con la versión que estaba
publicada el día en que se presentó.

## 13. Qué aplica hoy y qué está en construcción

| Regla | Estado al 2026-12-23 |
|---|---|
| Reclamar una llamada propia, cobrada y con la ganancia todavía retenida | Aplica |
| Un solo reclamo por llamada; texto de 10 a 2.000 caracteres | Aplica |
| Un reclamo abierto frena la liberación de esa ganancia | Aplica |
| Decisión de rechazo, devolución total o devolución parcial, tomada por el equipo de Kiba | Aplica |
| La devolución vuelve por donde se pagó | Aplica |
| Motivo por categoría (sección 2) | En construcción |
| Respuesta del publicador y su plazo (sección 7) | En construcción |
| Decisión con lo que envió el usuario si el publicador no responde | En construcción |
| Registro público de decisiones con su transacción en Stellar (secciones 10 y 11) | En construcción |
