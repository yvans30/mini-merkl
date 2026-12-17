#!/usr/bin/env bash
# Offline end-to-end demo: fake node -> index -> distribute -> verify. No RPC provider needed.
# Run from the repository root:  bash scripts/demo.sh
set -euo pipefail
cd "$(dirname "$0")/.."

WORK="$(mktemp -d)"
PORT="${PORT:-8599}"
stop_node() {
  if [ -n "${NODE_PID:-}" ]; then kill "$NODE_PID" 2>/dev/null || true; wait "$NODE_PID" 2>/dev/null || true; fi
  rm -rf "$WORK"
}
trap stop_node EXIT

PORT="$PORT" node scripts/fake-node.mjs & NODE_PID=$!
sleep 1

# BLOCK_RPC_URL too: a local .env could otherwise send block reads to a real node.
export RPC_URL="http://127.0.0.1:$PORT" BLOCK_RPC_URL="http://127.0.0.1:$PORT" CHAIN_ID=1 START_BLOCK=0 CONFIRMATIONS=0
export TOKEN=0x7070707070707070707070707070707070707070 DB_PATH="$WORK/demo.db"

echo "== index";      npx tsx src/cli/index.ts
echo "== distribute"; npx tsx src/cli/distribute.ts --campaign scripts/demo-campaign.json --out "$WORK/rewards.json"
echo "== rewards.json"; cat "$WORK/rewards.json"; echo
# B holds 10^30 tokens, so A's rounded-down share is 0 and A is not in the distribution: both outcomes are shown.
echo "== verify B"; npx tsx src/cli/verify.ts --user 0x00000000000000000000000000000000000000bb --file "$WORK/rewards.json"
echo "== verify A (expected: not found)"
npx tsx src/cli/verify.ts --user 0x00000000000000000000000000000000000000aa --file "$WORK/rewards.json" || true
