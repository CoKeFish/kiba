# kiba-usage — contadores de uso para la reputación

Contrato de Soroban que guarda, por servicio, las llamadas pagadas, el volumen, los
reembolsos y cuántas llamadas pagadas hizo cada cliente. Es la parte on-chain de la capa
de reputación (D2 del Instaward 1): una calificación en Stellar 8004 solo cuenta si quien
la firmó tiene al menos una llamada pagada a ese servicio aquí.

## Por qué es un contrato aparte y por qué registra por lote

En el flujo normal ninguna llamada pasa por un contrato: se cobran de créditos o del
depósito y lo ganado se junta en escrows por tandas. Por eso el gateway registra cada
tanda con `record_batch` cuando fondea su retención, en vez de actualizar los contadores
en cada pago. El contrato de pagos no se toca. Las decisiones completas están en el
workspace de Kiba (D2 · Reputación → Decisiones, DR-01 y DR-02).

## Interfaz

| Función | Quién | Qué hace |
|---|---|---|
| `__constructor(admin, reporter)` | al desplegar | Fija quién administra y quién escribe |
| `record_batch(service, batch_id, entries, calls_hash)` | reporter | Suma una tanda. Cada entrada es `{client, week, calls, volume}`: lo que pagó un cliente en una semana. Las llamadas de usuarios sin wallet van juntas, con `client` vacío. Rechaza un `batch_id` repetido y una semana futura |
| `record_refund(service, client, amount, claim_id, week)` | reporter | Suma un reembolso aprobado a la semana de la llamada devuelta. Rechaza un `claim_id` repetido |
| `link_identity(service, agent_id)` | reporter | Guarda el `agent_id` del servicio en Stellar 8004 |
| `stats(service)` | cualquiera | Contadores acumulados del servicio (`ServiceStats`) |
| `weeks(service, from, to)` | cualquiera | Contadores del servicio semana por semana (`WeekStats`) |
| `client_calls(service, client)` | cualquiera | Llamadas pagadas de un cliente a un servicio, acumuladas |
| `client_weeks(service, client, from, to)` | cualquiera | Llamadas y reembolsos de un cliente semana por semana (`ClientWeek`) |
| `current_week()` | cualquiera | Semana en curso según el ledger |
| `identity(service)` | cualquiera | `agent_id` en 8004, si existe |
| `batch(batch_id)` | cualquiera | Hash de las llamadas de un lote, si ya se registró |
| `set_reporter(reporter)` | admin | Cambia la clave que escribe |
| `upgrade(wasm_hash)` | admin | Reemplaza el código sin perder los contadores |

Eventos: `("usage", service)` con `(batch_id, llamadas, volumen, calls_hash)`,
`("refund", service)` con `(claim_id, client, amount, week)` e `("identity", service)` con
el `agent_id`. Un lote emite un solo evento, no uno por cliente.

## Semanas

La fórmula de reputación le quita peso a lo viejo, así que para recalcularla hay que saber
cuándo pasó cada cosa (decisión DR-11). Por eso, además de los acumulados, todo se guarda
por semana. Una semana es `timestamp / 604800`: semanas enteras en UTC contadas desde 1970
(empiezan en jueves).

Cada semana de un servicio y cada semana de un cliente es una entrada propia, pequeña y de
tamaño fijo. No hay listas que crezcan con el tiempo, así que el costo de registrar un lote
no depende de la historia del servicio.

Un lote corresponde a una retención completa aunque cruce varias semanas (hasta 8), para
que su total siga cuadrando con el monto del escrow.

Con la lista de clientes de un servicio, cualquiera comprueba que no falta ninguno: en cada
semana, la suma de las llamadas de los clientes tiene que dar `paid_calls - anon_calls`.

## Límites

Un lote acepta hasta 90 entradas y 8 semanas distintas. En el peor caso escribe 191
entradas según la medición del test `lote_de_max_entries_se_acepta`, por debajo del límite
de 200 entradas escritas por transacción de mainnet. Un lote más grande se parte en varios
`record_batch`, cada uno con su `batch_id`. Cada entrada vive 120 días desde su última
escritura; después se archiva, y cualquiera puede restaurarla.

## En testnet

| | |
|---|---|
| Contrato | [`CAB6AANYKKMTEXTSG463CZTLW7ZXKGMDQOW4SFLPPXAYFE4SANCBX3LL`](https://stellar.expert/explorer/testnet/contract/CAB6AANYKKMTEXTSG463CZTLW7ZXKGMDQOW4SFLPPXAYFE4SANCBX3LL) |
| Hash del wasm | `d4cdeafa98b1e25a913b068a2b6e2bcaa4a92eb6e91e8a85fb7d85896c2910a4` |
| Desplegado | 2026-12-06 |
| Admin | `GAERWDWV32WUNFWMUD43RKA6TANL65354QDAOT5V7PFYSTIV6BUDM76W` |
| Reporter | `GAJCSYRAPRSSPO3OSN2Q4RP2ZSCJQYNAJIB22S6ZTNAJPAAPEC6KP5GT` |

El reporter es una clave dedicada solo a este contrato, aparte de la tesorería. El gateway
la recibe en `KIBA_USAGE_REPORTER_SECRET` y la dirección del contrato en
`KIBA_USAGE_CONTRACT_ID`. El servicio `prueba-fase1` tiene dos lotes y un reembolso de
prueba (`batch_id` 9000000000000000001 y 9000000000000000002, `claim_id`
9000000000000000001); no es un servicio del catálogo.

El primer despliegue del 2026-12-06,
`CBDROPUBSQ5KME7PM24LRTJIVAUNKPTN55EOTV5EEUTGO36LOYRJXHIX`, guardaba solo acumulados y
quedó reemplazado por este. No se usa.

## Tests

```bash
cargo test
```

## Desplegar en testnet

```bash
REPORTER=G... bash scripts/deploy-testnet.sh
```
