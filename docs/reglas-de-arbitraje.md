# Reglas de arbitraje de reclamos de Kiba

**Borrador v0.2 · 2026-12-30** · [English version](arbitration-rules.md)

> Este documento es un borrador y puede cambiar antes de la versión 1.0. La sección 13 dice qué
> partes ya aplica Kiba hoy y cuáles están en construcción.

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
2. Fue a un servicio publicado en el catálogo de Kiba que cobra a través de Kiba. Los servicios
   externos y las compras con licencia quedan fuera (sección 3).
3. Se cobró y no se devolvió.
4. La ganancia de esa llamada sigue retenida (ver los plazos en la sección 4).

Y por uno de estos motivos:

| Motivo | Ejemplo |
|---|---|
| No entregó nada | La respuesta llegó vacía o solo con un mensaje de error, y la llamada se cobró. |
| Entregó algo distinto de lo que describe | El servicio dice que traduce al inglés y devolvió el mismo texto sin traducir. |
| Entregó la respuesta incompleta o dañada | Un archivo que no abre, un resultado cortado a la mitad. |
| La respuesta intenta darle órdenes a tu asistente | El texto de la respuesta le dice al asistente que compre otro servicio o que cambie tus ajustes. |

## 3. Qué no se puede reclamar

- Una llamada que falló y que Kiba ya devolvió sola. Si el servicio no responde, Kiba devuelve
  el dinero en el momento; no hace falta reclamar.
- Una llamada gratis.
- Una llamada que ya tuvo un reclamo. Hay un solo reclamo por llamada; el segundo se rechaza.
- Una llamada cuyo plazo ya pasó. Ese reclamo se rechaza.
- El precio. Estas reglas no sirven para discutir cuánto cuesta un servicio.
- Un pago a una API externa. Son dos casos: una API que llamaste con su dirección web, y un
  servicio externo, que es una API que cobra por su cuenta y que alguien listó en el catálogo.
  En los dos el pago le llega a la API en el momento y Kiba no retiene nada: no hay de dónde
  devolver.
- Una compra con licencia, es decir, contenido que se entrega con un documento de licencia. El
  pago le llega al publicador en el momento, porque esa transacción es la prueba de la
  licencia, y no queda nada retenido. En esta versión no se puede reclamar; se revisa antes de
  la versión 1.0.
- Un error de cobro de Kiba, como la misma llamada cobrada dos veces. No es culpa del
  publicador y no se resuelve con estas reglas: repórtalo al equipo de Kiba por el contacto que
  aparece en kiba.tools.
- Un resultado correcto que no te sirvió. El servicio tiene que entregar lo que describe; no
  responde por lo que tú esperabas hacer con eso.

## 4. Plazos

**Para reclamar.** Desde el momento de la llamada y hasta que la ganancia de esa llamada se
libere. Cuánto tarda en liberarse depende del publicador:

| Publicador | Días retenidos |
|---|---|
| Nuevo | 14 |
| Verificado | 3 |
| De confianza | 1 |

Los días cuentan desde que la ganancia entra a la retención, no desde la llamada, así que el
plazo real es algo más largo que el número de la tabla. El panel muestra, en cada llamada, la
fecha hasta la que puedes reclamarla cuando ya se conoce.

**Para que responda el publicador.** 48 horas desde que el reclamo aparece en su panel.

**Para que Kiba decida.** 72 horas desde que el publicador responde o desde que se le acaba el
plazo. Si al publicador no se le pregunta (sección 7), 72 horas desde que se presenta el reclamo.

Mientras un reclamo está abierto, la retención donde está esa ganancia no se libera, aunque sus
días se cumplan. Una retención reúne las ganancias de un servicio en un período, así que las
demás ganancias de ese período esperan también. Si Kiba se pasa de su plazo, el reclamo sigue
abierto y la ganancia sigue retenida: nadie gana ni pierde por el retraso.

## 5. Cómo se presenta un reclamo

Lo presenta la persona dueña de la cuenta, desde el panel, en la llamada que quiere reclamar.
Un asistente o una API key no pueden presentar reclamos: reclamar es una decisión de la
persona.

Tienes que escoger un motivo de la sección 2 y contar qué pasó, con al menos 10 caracteres y
máximo 2.000. Tiene que poderse leer: lleva al menos una letra o un número, y los caracteres que
no se ven se quitan antes de guardarlo. Para el mínimo cuenta lo que se lee: varios espacios o
saltos de línea seguidos cuentan como uno, y lo que se ve como un recuadro vacío no cuenta. Lo
mismo vale para lo que escriben el publicador y quien decide.

Una cuenta puede tener hasta 20 reclamos abiertos a la vez. Cuando se decide alguno, puede
presentar otro. Los reclamos en los que Kiba ya se pasó de su plazo no cuentan para ese tope: el
retraso de Kiba no le quita a nadie el tiempo para reclamar otra llamada.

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

Lo que Kiba guardó de la llamada pesa más que lo que diga cualquiera de las dos partes. Si aun
así la evidencia no alcanza para saber qué pasó:

- Si el publicador respondió, el reclamo se rechaza: quien reclama tiene que mostrar el fallo.
- Si el publicador no respondió, vale lo que contó el usuario, salvo que lo contradiga lo que
  Kiba guardó de la llamada.
- Si al publicador no se le preguntó (sección 7), nadie dejó de responder: el reclamo se
  rechaza, igual que cuando el publicador respondió.

## 7. La respuesta del publicador

Cuando entra un reclamo, el publicador lo ve en su panel con el motivo y con la llamada. Tiene
48 horas para hacer una de tres cosas:

1. **Aceptar** la devolución total.
2. **Proponer** una devolución parcial y explicar por qué.
3. **No aceptar** y explicar por qué la llamada se entregó bien.

Su respuesta queda guardada con el reclamo. Si acepta la devolución total, Kiba la decide así
sin más trámite.

**Si el publicador no responde antes del plazo, el reclamo se decide con lo que envió el
usuario.** Queda anotado que no respondió.

Responde la cuenta que publicaba el servicio cuando se hizo la llamada. Kiba lo deja anotado
con cada llamada cobrada: es la cuenta que en ese momento tenía vinculada la wallet dueña del
servicio en el registro o, si ninguna la tenía, la última que la tuvo. Una cuenta que vincula
otra wallet sigue respondiendo por lo que registró con la anterior. Lo que pase después no
cambia a quién se le pregunta: ni dar de baja el servicio, ni volver a registrarlo desde otra
cuenta, ni cambiar de wallet. Quien registra después ese mismo nombre no responde por las
llamadas anteriores ni las ve.

Si en ese momento la wallet dueña del servicio no era ni había sido de ninguna cuenta de Kiba,
responde la cuenta que la tenga vinculada cuando se presenta el reclamo, y si no hay, la cuenta
de la wallet que cobró esa llamada: de su ganancia saldría la devolución. En los dos casos, si
ninguna cuenta la tiene vinculada, vale la última que la tuvo. Vincular una wallet pide firmar
con ella. Si tampoco hay, no hay a quién preguntarle: el reclamo pasa directo a la decisión de
Kiba, y tanto en el reclamo como en el registro queda que al publicador no se le preguntó.

En las llamadas anteriores a esta versión de las reglas Kiba no tiene anotado ese dato:
responde la cuenta de la wallet que cobró la llamada (la que la tiene vinculada o, si ninguna,
la última que la tuvo).

Si reclamas una llamada a un servicio que publicas tú, tampoco hay etapa del publicador: el
reclamo pasa directo a Kiba y lo decide una cuenta que no es la tuya.

## 8. Las decisiones posibles

| Decisión | Cuándo |
|---|---|
| **Devolución total** | El servicio no entregó nada, o entregó algo que no corresponde a lo que describe. Se devuelve todo lo que pagaste por esa llamada. |
| **Devolución parcial** | El servicio entregó una parte útil. Se devuelve la parte que no se entregó, redondeada a favor del usuario. Por ejemplo: pidió 10 resultados y llegaron 6, se devuelve el 40 %. Si la parte no se puede medir, Kiba fija el porcentaje y lo explica en la decisión. |
| **Rechazo** | El servicio entregó lo que describe, o el reclamo no tiene un motivo de la sección 2. |

Cada decisión lleva una explicación corta, que ven el usuario y el publicador.

Kiba puede rechazar sin más trámite los reclamos repetidos y sin fundamento de una misma
cuenta. «Repetidos» quiere decir que esa cuenta tiene al menos otros dos reclamos, sobre
cualquier servicio y estén abiertos o ya decididos. Ese rechazo no espera la respuesta del
publicador: en el reclamo y en el registro queda que no se le preguntó, y el registro público
dice que fue sin más trámite.

## 9. Quién decide

El equipo de Kiba. La cuenta que decide un reclamo no puede ser la cuenta que reclama, ni la
del publicador de ese servicio (quien responde el reclamo, quien lo tiene hoy en su lista y
quien tiene o tuvo vinculada la wallet que era dueña del servicio cuando se hizo la llamada), ni
la de quien cobró esa llamada (quien tiene o tuvo vinculada la wallet que la cobró).

En esta versión la decisión es final: no hay apelación ni árbitros de fuera del equipo.

## 10. Cómo se ejecuta la decisión

- **La devolución te llega cuando se decide, por donde pagaste:** a tus créditos si pagaste con
  créditos, a tu depósito si pagaste con el depósito.
- **Sale de la ganancia del publicador.** Kiba te la adelanta y la recupera de esa ganancia
  antes de que le llegue al publicador. Lo que no se devuelve se le libera al publicador cuando
  termina su retención.
- **Cada decisión, sea devolución o rechazo, queda anotada en Stellar con una transacción
  propia.** Esa transacción lleva la huella (hash) de los datos de la decisión que aparecen en
  el registro público, así que cualquiera puede comprobar que el registro no cambió después.
- **El escrow también tiene su enlace.** Cuando la retención de esa ganancia se libera o se
  reparte, el enlace de esa transacción se añade al registro.

## 11. El registro público

Cada reclamo decidido queda en un registro público, que se puede leer sin iniciar sesión, con:

- número del reclamo;
- servicio;
- día en que se presentó y día en que se decidió;
- motivo, por categoría;
- qué hizo el publicador: aceptó, propuso una parte, no aceptó, no respondió o no se le preguntó
  (sección 7, y el rechazo sin más trámite de la sección 8);
- decisión, monto reclamado y monto devuelto;
- si fue un rechazo sin más trámite;
- versión de las reglas con la que se decidió;
- los enlaces de sus transacciones en Stellar.

**El registro no incluye la identidad del usuario ni el contenido de la llamada.** No lleva el
nombre, el correo ni la wallet de quien reclamó, ni el identificador de la llamada, ni lo que
escribieron el usuario, el publicador o Kiba.

Aparte de este registro, cuando un reclamo termina en devolución Kiba la suma en su contrato de
uso en Stellar, que lleva las cuentas de cada servicio. Hoy esa anotación incluye el número del
reclamo y, si la cuenta tiene una wallet, su dirección. No incluye nombre ni correo.

## 12. Cambios a estas reglas

Las reglas llevan número de versión y fecha. Un reclamo se decide con la versión que estaba
publicada el día en que se presentó.

| Versión | Fecha | Qué cambió |
|---|---|---|
| 0.1 | 2026-12-24 | Primer borrador. |
| 0.2 | 2026-12-30 | Hasta 20 reclamos abiertos por cuenta. El texto tiene que poderse leer. Responde la cuenta que publicaba el servicio cuando se hizo la llamada, anotada con el cobro; qué pasa cuando no tenía cuenta o lo reclama quien lo publica, y cómo se decide entonces. El rechazo sin más trámite pide otros dos reclamos de la misma cuenta. La cuenta que cobró la llamada es parte. El registro dice «no se le preguntó» y enlaza el contrato del escrow. |

## 13. Qué aplica hoy y qué está en construcción

| Regla | Estado al 2027-01-04 |
|---|---|
| Reclamar una llamada propia, cobrada y con la ganancia todavía retenida | Aplica |
| Un solo reclamo por llamada; texto de 10 a 2.000 caracteres | Aplica |
| Un reclamo abierto frena la liberación de esa retención | Aplica |
| Decisión de rechazo, devolución total o devolución parcial, tomada por el equipo de Kiba | Aplica |
| La devolución llega al decidir y vuelve por donde se pagó | Aplica |
| Los pagos a API externas no se pueden reclamar | Aplica |
| Las compras con licencia no se pueden reclamar | Aplica |
| Solo la persona, desde el panel, presenta el reclamo (sección 5) | Aplica |
| Motivo por categoría (sección 2) | Aplica |
| Respuesta del publicador, su plazo y el plazo de Kiba (secciones 4 y 7) | Aplica |
| Si el publicador no responde, queda anotado y el reclamo pasa a decisión de Kiba con lo que envió el usuario | Aplica |
| Explicación en cada decisión (sección 8) | Aplica. Es obligatoria |
| La cuenta que decide no puede ser parte del caso (sección 9) | Aplica |
| Hasta 20 reclamos abiertos por cuenta, sin contar aquellos en los que Kiba se pasó de su plazo (sección 5) | Aplica |
| Responde la cuenta que publicaba el servicio cuando se hizo la llamada, anotada con el cobro; una cuenta que cambia de wallet sigue respondiendo por lo que registró con la anterior; si no tenía cuenta, la que tenga la wallet dueña o la que cobró; un reclamo sobre un servicio propio pasa directo a Kiba (sección 7) | Aplica |
| Rechazo sin más trámite solo para una cuenta con al menos otros dos reclamos, y dicho en el registro (sección 8) | Aplica |
| Transacción en Stellar de cada decisión, con la huella de sus datos públicos (sección 10) | Aplica |
| Registro público sin iniciar sesión (sección 11) | Aplica |
| Enlace del escrow en el registro (sección 10) | Aplica en parte. El registro enlaza el contrato del escrow y dice si la retención sigue retenida, se liberó o se repartió, y qué día. El enlace directo a la transacción de esa liberación o de ese reparto está en construcción |

Los reclamos presentados antes del 2027-01-04 se deciden con las reglas de ese momento: no
tienen motivo por categoría ni etapa del publicador. Los que ya estaban decididos aparecen en el
registro sin transacción propia, y el registro lo dice.
