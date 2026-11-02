import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { verifyUser, type Distribution } from "../distribution.js";

const { values } = parseArgs({
  options: { user: { type: "string" }, file: { type: "string", default: "out/rewards.json" } },
});
if (!values.user) throw new Error("usage: npm run verify -- --user 0x.. [--file out/rewards.json]");

const dist = JSON.parse(readFileSync(values.file!, "utf8")) as Distribution;
const res = verifyUser(dist, values.user);
if (res.status === "valid") console.log(`VALID: ${values.user} can claim ${res.amount} against root ${dist.root}`);
else if (res.status === "not-found") console.log(`NOT FOUND: ${values.user} has no reward in this distribution`);
else console.log(`INVALID: the proof of ${values.user} does not match root ${dist.root}`);
process.exit(res.status === "valid" ? 0 : 1);
