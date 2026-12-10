import { loadConfig } from "../config.js";
import { openDb, runIndexer } from "../indexer/indexer.js";
import { viemChainClient } from "../indexer/viem-client.js";

const config = loadConfig();
const db = openDb(config.DB_PATH);
const result = await runIndexer(viemChainClient(config.RPC_URL, config.BLOCK_RPC_URL), db, {
  chainId: config.CHAIN_ID,
  token: config.TOKEN,
  startBlock: config.START_BLOCK,
  confirmations: config.CONFIRMATIONS,
  maxRange: config.MAX_RANGE,
});
if (result.rolledBackTo !== null) console.log(`reorg detected: rolled back to block ${result.rolledBackTo}`);
console.log(`indexed up to block ${result.cursor ?? "(nothing yet)"}`);
db.close();
