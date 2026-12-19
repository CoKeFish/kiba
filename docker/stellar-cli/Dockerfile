# syntax=docker/dockerfile:1
#
# Imagen de herramientas CLI de Stellar / Soroban.
#
# Incluye:
#   - stellar CLI  → contract build/deploy/invoke, keys, network, tx, ...
#   - soroban      → alias histórico de `stellar`
#   - Rust + target wasm32-unknown-unknown → para COMPILAR contratos Soroban
#
# Pensada como contenedor de desarrollo: montas el repo en /workspace y corres
# los comandos de Stellar contra testnet/futurenet sin instalar nada en el host.

# El stellar-cli más reciente exige una versión de rustc relativamente nueva
# (26.x pide >= 1.92). Usamos una base acorde; ajustable con --build-arg.
ARG RUST_VERSION=1.95
FROM rust:${RUST_VERSION}-slim-bookworm

# Versión del CLI a instalar. Vacío = última publicada en crates.io.
# Fíjala (ej. 22.0.0) para builds reproducibles.
ARG STELLAR_CLI_VERSION=""

# Dependencias de sistema que requiere stellar-cli al compilarse:
#  - libdbus-1-dev / libudev-dev → soporte de hardware wallets (Ledger)
#  - libssl-dev / pkg-config     → TLS para hablar con el RPC por https
#  - git / curl / jq             → utilidades de scripting y despliegue
RUN apt-get update && apt-get install -y --no-install-recommends \
        build-essential \
        pkg-config \
        libssl-dev \
        libdbus-1-dev \
        libudev-dev \
        ca-certificates \
        curl \
        git \
        jq \
    && rm -rf /var/lib/apt/lists/*

# Target WebAssembly: los contratos Soroban compilan a wasm32-unknown-unknown.
RUN rustup target add wasm32-unknown-unknown

# Instala el CLI de Stellar desde crates.io (--locked respeta el Cargo.lock del
# crate, build reproducible). Es la vía oficial documentada y no depende de URLs
# de releases concretas. Compilar tarda varios minutos; queda cacheado en capa.
RUN if [ -n "$STELLAR_CLI_VERSION" ]; then \
        cargo install --locked stellar-cli --version "$STELLAR_CLI_VERSION"; \
    else \
        cargo install --locked stellar-cli; \
    fi \
    && ln -sf "$(command -v stellar)" /usr/local/bin/soroban

# Sanity check: que el binario quedó instalado y responde.
RUN stellar --version && soroban --version

# stellar-cli 26+ compila los contratos para wasm32v1-none (target Soroban
# moderno: wasm sin atómicos ni bulk-memory). Capa propia para no invalidar
# el cache de la instalación del CLI de arriba.
RUN rustup target add wasm32v1-none

WORKDIR /workspace

# Sin argumentos, muestra la ayuda. Sobrescribe el comando para operar:
#   docker run --rm -it kiba/stellar-cli stellar keys generate alice
CMD ["stellar", "--help"]
