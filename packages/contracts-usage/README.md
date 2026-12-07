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
| `record_batch(service, batch_id, entries, anon_calls, anon_volume, calls_hash)` | reporter | Suma una tanda: llamadas y volumen por cliente, más las de usuarios sin wallet. Rechaza un `batch_id` repetido. Máximo 150 clientes por lote |
| `record_refund(service, client, amount, claim_id)` | reporter | Suma un reembolso aprobado. Rechaza un `claim_id` repetido |
| `link_identity(service, agent_id)` | reporter | Guarda el `agent_id` del servicio en Stellar 8004 |
| `stats(service)` | cualquiera | Contadores del servicio (`ServiceStats`) |
| `client_calls(service, client)` | cualquiera | Llamadas pagadas de un cliente a un servicio |
| `identity(service)` | cualquiera | `agent_id` en 8004, si existe |
| `batch(batch_id)` | cualquiera | Hash de las llamadas de un lote, si ya se registró |
| `set_reporter(reporter)` | admin | Cambia la clave que escribe |
| `upgrade(wasm_hash)` | admin | Reemplaza el código sin perder los contadores |

Eventos: `("usage", service)` con `(batch_id, llamadas, volumen, calls_hash)`,
`("refund", service)` con `(claim_id, client, amount)` e `("identity", service)` con el
`agent_id`. Un lote emite un solo evento, no uno por cliente.

## Límites

Un lote de 150 clientes escribe 153 entradas según la medición del test
`lote_de_max_entries_se_acepta`, por debajo del límite de 200 entradas escritas por
transacción de mainnet. Un lote más grande se parte en varios
`record_batch`, cada uno con su `batch_id`. Cada entrada vive 120 días desde su última
escritura; si un servicio deja de usarse más tiempo, se archiva y se restaura al volver
a escribirlo.

## En testnet

| | |
|---|---|
| Contrato | [`CBDROPUBSQ5KME7PM24LRTJIVAUNKPTN55EOTV5EEUTGO36LOYRJXHIX`](https://stellar.expert/explorer/testnet/contract/CBDROPUBSQ5KME7PM24LRTJIVAUNKPTN55EOTV5EEUTGO36LOYRJXHIX) |
| Hash del wasm | `d0ea5bf30c8ed57eba4335ceb08c09f9b90de0606d9e24f2797336a71e99233b` |
| Desplegado | 2026-12-06 |
| Admin | `GAERWDWV32WUNFWMUD43RKA6TANL65354QDAOT5V7PFYSTIV6BUDM76W` |
| Reporter | `GA2GWVZ2BE7LTUAA426EJ5DS4OHHJWSZ6D6JPKMY3CCPMZXZWTX7J7MI` (temporal, de prueba) |

El reporter es una clave de prueba: hay que cambiarlo con `set_reporter` por la clave del
gateway antes de registrar lotes reales. El servicio `prueba-fase1` tiene un lote y un
reembolso de prueba (`batch_id` y `claim_id` 9000000000000000001); no es un servicio del
catálogo.

## Tests

```bash
cargo test
```

## Desplegar en testnet

```bash
REPORTER=G... bash scripts/deploy-testnet.sh
```
