#!/usr/bin/env bash
#
# Despliega el contrato de uso (contadores para la reputación del D2) en testnet.
# Desde packages/contracts-usage:
#
#   REPORTER=G... bash scripts/deploy-testnet.sh
#
# Variables:
#   REPORTER  (obligatoria) — dirección de la clave del gateway que va a registrar los lotes.
#                             Se puede cambiar después con set_reporter.
#   NETWORK   (default: testnet)
#   IDENTITY  (default: kiba-usage-admin) — identidad del CLI; queda como admin del contrato.
set -euo pipefail

: "${REPORTER:?Falta REPORTER: la dirección de la clave del gateway que registra los lotes}"
NETWORK="${NETWORK:-testnet}"
IDENTITY="${IDENTITY:-kiba-usage-admin}"

# 1. Identidad del admin: crear y fondear con friendbot si no existe.
if ! stellar keys address "$IDENTITY" >/dev/null 2>&1; then
  echo "→ generando identidad '$IDENTITY' en $NETWORK (fondeo friendbot)"
  stellar keys generate "$IDENTITY" --network "$NETWORK" --fund
fi
ADMIN="$(stellar keys address "$IDENTITY")"
echo "→ admin:    $ADMIN"
echo "→ reporter: $REPORTER"

# 2. Compilar a wasm (stellar-cli 26+ compila para wasm32v1-none).
echo "→ compilando contrato"
stellar contract build
TARGET_DIR="${CARGO_TARGET_DIR:-target}"
WASM="$TARGET_DIR/wasm32v1-none/release/kiba_usage.wasm"
echo "→ sha256 del wasm: $(sha256sum "$WASM" | cut -d' ' -f1)"

# 3. Desplegar con el constructor (admin, reporter).
echo "→ desplegando a $NETWORK"
CONTRACT_ID="$(stellar contract deploy --wasm "$WASM" --source "$IDENTITY" --network "$NETWORK" \
  -- --admin "$ADMIN" --reporter "$REPORTER")"

echo
echo "✅ Desplegado en $NETWORK"
echo "   KIBA_USAGE_CONTRACT_ID=$CONTRACT_ID"
echo "   Explorer: https://stellar.expert/explorer/$NETWORK/contract/$CONTRACT_ID"
