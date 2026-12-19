# Stellar CLI — imagen de herramientas

Contenedor con el toolchain de Stellar/Soroban para construir y desplegar los
contratos del marketplace sin instalar nada en tu máquina.

**Incluye:** `stellar` CLI (y el alias `soroban`), Rust y el target
`wasm32-unknown-unknown` para compilar contratos Soroban.

## Construir la imagen

```bash
docker build -t kiba/stellar-cli docker/stellar-cli
```

El primer build compila `stellar-cli` desde fuente (varios minutos); luego queda
cacheado. Para fijar una versión concreta y tener builds reproducibles:

```bash
docker build --build-arg STELLAR_CLI_VERSION=22.0.0 -t kiba/stellar-cli docker/stellar-cli
```

## Uso

Verificar que quedó bien:

```bash
docker run --rm kiba/stellar-cli stellar --version
```

Shell interactiva con el repo montado en `/workspace`:

```bash
docker run --rm -it -v "${PWD}:/workspace" kiba/stellar-cli bash
```

### Persistir llaves y configuración

El CLI guarda identidades y redes en `~/.config/stellar`. Monta un volumen para
que sobrevivan entre contenedores:

```bash
docker run --rm -it \
  -v "${PWD}:/workspace" \
  -v stellar-config:/root/.config/stellar \
  kiba/stellar-cli bash
```

En PowerShell (Windows) reemplaza `${PWD}` por `${PWD}` también funciona, o usa
la ruta absoluta: `-v "C:\Users\...\kiba:/workspace"`.

### Flujo típico (testnet)

```bash
# 1. Crear y fondear una identidad en testnet
stellar keys generate alice --network testnet --fund

# 2. Compilar el contrato Soroban (desde packages/contracts-soroban)
stellar contract build

# 3. Desplegar a testnet
stellar contract deploy \
  --wasm target/wasm32-unknown-unknown/release/kiba.wasm \
  --source alice --network testnet

# 4. Invocar
stellar contract invoke --id <CONTRACT_ID> --source alice --network testnet -- --help
```

## Notas

- La imagen trae Rust completo (no solo el binario del CLI) a propósito: así
  compilas los contratos dentro del mismo contenedor.
- Para CI o imágenes más livianas que solo necesiten el binario `stellar` (sin
  compilar contratos), se puede hacer una variante multi-stage que copie solo el
  ejecutable a una base `debian:bookworm-slim`.
