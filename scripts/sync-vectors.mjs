// Copies the contract repo's tests/vectors.json into vectors/ and records its hash, so CI can fail when the SDK and
// the program disagree about a commitment (AC-4). Usage: node scripts/sync-vectors.mjs [path-to-vectors.json]
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const from = process.argv[2] ? new URL(process.argv[2], `file://${process.cwd()}/`) : new URL("../../sama-contract/tests/vectors.json", import.meta.url);
if (!existsSync(from)) {
  console.log(`No contract vectors at ${from.pathname} yet; keeping the bootstrap vectors from gen-vectors.mjs.`);
  process.exit(0);
}
mkdirSync(new URL("../vectors/", import.meta.url), { recursive: true });
copyFileSync(from, new URL("../vectors/vectors.json", import.meta.url));
const sha = createHash("sha256").update(readFileSync(from)).digest("hex");
writeFileSync(new URL("../vectors/VECTORS_SHA256", import.meta.url), `${sha}\n`);
console.log(`synced vectors.json (sha256 ${sha.slice(0, 12)}…)`);
