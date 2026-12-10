---
title: "Puntaje de confianza"
description: "Qué mide el puntaje de cada servicio, con qué datos se calcula y cómo comprobarlo tú mismo contra Stellar."
---

# Puntaje de confianza

En el catálogo, cada servicio muestra **«Confianza N%»**. Ese número ordena el catálogo y lo ven también los asistentes (Claude, Cursor) cuando buscan un servicio.

Esta página explica qué mide, con qué datos se calcula y cómo puedes **volver a calcularlo tú mismo** sin confiar en Kiba.

## Qué mide

El puntaje es la probabilidad de que una llamada pagada al servicio **salga bien**, calculada con cautela. Sale de tres preguntas:

| Pregunta | Qué se cuenta |
|---|---|
| **Sin reclamo** | ¿La llamada pagada terminó sin un reembolso aprobado? |
| **Utilidad** | ¿Quien pagó dijo que el resultado le sirvió (pulgar arriba o abajo)? |
| **Fiabilidad** | ¿El servicio respondió sin error? |

Para cada pregunta se parte de un promedio fijo (lo que se supone de un servicio del que no se sabe nada) y cada dato nuevo lo mueve. De cada una no se toma el promedio sino un **valor pesimista**: el que el servicio supera 9 de cada 10 veces. El puntaje es el producto de los tres.

Por eso un servicio con pocas llamadas tiene un puntaje moderado aunque todo le haya salido bien: todavía no hay suficientes datos para estar seguros. El puntaje sube a medida que más clientes distintos pagan y quedan conformes.

:::note[Lo que verás en el catálogo]
- **Nuevo**: el servicio todavía tiene menos de 3 llamadas pagadas que cuenten.
- **Confianza N%**: el puntaje, con al menos 3 llamadas pagadas.
- **Muchas fallas**: más de la mitad de sus llamadas recientes fallaron o se reembolsaron.
:::

## Qué cuenta y qué no

- **Solo cuentan las llamadas pagadas.** Una calificación solo vale si esa wallet le pagó al menos una llamada al servicio en las últimas 12 semanas.
- **Una calificación por wallet.** Si calificas otra vez, la nueva reemplaza a la anterior.
- **Lo reciente pesa más.** Cuentan las últimas 12 semanas, y cada dato pesa la mitad a los 30 días.
- **Nadie pesa demasiado.** Un mismo cliente tiene un peso máximo, haga las llamadas que haga, y pesa la mitad en su primera semana con el servicio. Mil llamadas desde una sola wallet no pesan más que tres.
- **Quien publica no se califica a sí mismo.** No cuentan la wallet que cobra el servicio ni las wallets que Kiba identificó como ligadas a quien lo publicó.
- **Un dueño nuevo empieza de cero.** Si el servicio cambia de dueño, no hereda el puntaje del anterior.

La fórmula es una sola y es pública: el archivo [`score.ts`](https://github.com/CoKeFish/kiba/blob/main/packages/gateway/src/score.ts) del repositorio. Es el mismo código que usa el catálogo, no depende de nada más, y con los mismos datos da siempre el mismo número.

## De dónde sale cada dato

Kiba no guarda estos datos solo en su base: los escribe en **Stellar**, donde cualquiera puede leerlos.

| Dato | Dónde está | Quién lo escribe |
|---|---|---|
| Llamadas pagadas por wallet y por semana | Contrato de uso de Kiba | Kiba, por tandas, cuando las llamadas se cobran |
| Reembolsos aprobados | Contrato de uso de Kiba | Kiba, al aprobar cada reclamo |
| Calificaciones (pulgar arriba o abajo) | Stellar 8004, registro de reputación | **La wallet de quien califica**, con su propia firma |
| Fiabilidad de la semana | Stellar 8004, registro de reputación | Kiba, una vez por semana |
| Identidad del servicio y su dueño | Stellar 8004, registro de identidad | La wallet dueña del servicio |

Contratos en la **testnet** de Stellar:

| Contrato | Dirección |
|---|---|
| Contrato de uso de Kiba | `CAB6AANYKKMTEXTSG463CZTLW7ZXKGMDQOW4SFLPPXAYFE4SANCBX3LL` |
| Stellar 8004, identidad | `CDE3K4COIAGWNNJQQLL26SYI3KBJF5FUDHXG5FA6GYDJCG7T5V7FIWZH` |
| Stellar 8004, reputación | `CBZEAGIEI3HXMDRLF44KLQJQQOH6LCYWWSGJVSYQYQO2HQ6DDGZ7HT55` |
| Dirección con la que escribe Kiba | `GAJCSYRAPRSSPO3OSN2Q4RP2ZSCJQYNAJIB22S6ZTNAJPAAPEC6KP5GT` |

### Lo que afirma Kiba y no la cadena

Dos datos son afirmaciones de Kiba, y conviene saberlo:

- **La fiabilidad.** Una llamada que falla no se cobra, así que no deja nada en la cadena. Kiba la mide y publica el resultado en Stellar 8004 una vez por semana, junto con un documento público cuya huella queda en la transacción. Puedes comprobar que el número del puntaje es el que Kiba publicó y que el documento no se cambió después, pero no la medición.
- **Las wallets ligadas a quien publica.** Que la wallet dueña no cuenta es una regla pública y se puede comprobar. Las demás wallets que Kiba marca son una decisión de Kiba: aparecen en los datos públicos del servicio para que se vea cuáles son.

## Los datos de un servicio

Cada servicio con puntaje tiene una dirección pública, sin iniciar sesión, con el puntaje y **los datos exactos** con los que se calculó:

```
https://api.kiba.tools/v1/reputation/<servicio>
```

Trae las wallets que pagaron (con sus llamadas y reembolsos por semana), las calificaciones vigentes con la transacción de cada una, las wallets que no cuentan y la atestación de fiabilidad. No trae correos ni cuentas de Kiba: solo lo que ya es público en Stellar. La lista de servicios con puntaje está en `https://api.kiba.tools/v1/reputation`.

## Compruébalo tú mismo

El repositorio trae un programa que hace la comprobación completa. No necesita claves, cuenta ni base de datos: solo lee.

```bash
git clone https://github.com/CoKeFish/kiba.git
cd kiba && npm install
cd packages/gateway
npx tsx scripts/verificar-puntaje.mts <servicio>
```

Con `--todos` revisa todos los servicios que tienen puntaje.

El programa hace dos cosas por separado:

1. **Recalcula el puntaje** con la fórmula del repositorio y los datos que publica Kiba. Tiene que dar el mismo número.
2. **Compara cada dato con Stellar**: la identidad y las llamadas pagadas en el contrato de uso, cada calificación y la atestación de fiabilidad en Stellar 8004, y la fecha de cada una en su transacción.

Las direcciones de los contratos están escritas en el programa: no las toma de lo que diga Kiba.

Qué puede responder:

| Resultado | Qué significa |
|---|---|
| **Coincide** | La fórmula da el mismo puntaje y los datos están en la cadena. |
| **No coincide** | Hay una diferencia, y dice cuál: por ejemplo, llamadas que la cadena no tiene o una calificación con otra fecha. |
| **Atrasado** | Lo que se pudo comparar coincide, pero la cadena tiene datos más nuevos. El catálogo se recalcula cada pocos minutos; si pasado ese tiempo sigue igual, cuenta como que no coincide. |
| **No se pudo verificar** | La red no respondió. No dice nada sobre el puntaje: se vuelve a intentar. |

Si Kiba dejara por fuera un pulgar abajo, inflara las llamadas de un cliente o le cambiara la fecha a una calificación para que pese más, el programa lo muestra.

## Calificar sin pasar por Kiba

Las calificaciones viven en Stellar 8004, no en Kiba. Puedes calificar desde el panel o desde tu asistente, o escribir directamente en el registro de reputación con tu wallet. Kiba lee el registro y cuenta tu calificación igual, con las mismas reglas (tu wallet tiene que haberle pagado al servicio).

Para que cuente tiene que venir en el formato de Kiba: etiquetas `kiba` y `utilidad`, valor `100` (pulgar arriba) o `0` (pulgar abajo), sin decimales. Si la revocas en el registro, deja de contar.

## Límites conocidos

- La fecha de una calificación sale de su transacción. Si Kiba encuentra una calificación directa cuando su transacción ya no está a la mano, la cuenta desde la semana en que la vio, y el programa lo avisa.
- El puntaje se calcula por semanas enteras (UTC): no cambia durante la semana si no llegan datos nuevos.
- Por ahora todo corre en la testnet de Stellar.
