#!/bin/sh
# Deploys RainCheck. Usage: sh scripts/deploy.sh <local|bsc_testnet>
set -e
NETWORK=${1:-local}
cd "$(dirname "$0")/.."
if [ -f .env ]; then set -a; . ./.env; set +a; fi

case "$NETWORK" in
  local)
    # Public Anvil test keys, local chain only: #0 deploys, #9 is the mock attestor.
    DEPLOYER_PRIVATE_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
    ATTESTOR=0xa0Ee7A142d267C1f36714E4a8F75612F20a79720
    PRIMUS_VERIFIER=
    MOCK_PROOFS=true ;;
  bsc_testnet)
    # A copy of the Primus verifier that trusts the attestor used by the Primus SDKs.
    PRIMUS_VERIFIER=${PRIMUS_VERIFIER:-0x980201a11a460bE5213d75b708200C9A79BEf35B}
    MOCK_PROOFS=false ;;
  *) echo "Unknown network: $NETWORK (use local or bsc_testnet)"; exit 1 ;;
esac

if [ -z "$DEPLOYER_PRIVATE_KEY" ]; then
  echo "DEPLOYER_PRIVATE_KEY is empty. Add it to .env first."
  exit 1
fi

export DEPLOYER_PRIVATE_KEY PRIMUS_VERIFIER ATTESTOR MOCK_PROOFS
exec sh scripts/forge.sh script script/Deploy.s.sol --rpc-url "$NETWORK" --broadcast
