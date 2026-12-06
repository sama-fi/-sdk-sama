// Commitment test vectors, computed WITHOUT the SDK (node:crypto and a local base58 encoder), so the SDK is checked
// against an independent implementation. The Rust `sama-core` must reproduce the same hex; once the contract repo
// owns tests/vectors.json, `sync:vectors` copies that file here and this generator is only for bootstrapping.
import { createHash } from "node:crypto";
import { writeFileSync, mkdirSync } from "node:fs";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}
const bytes = (fill, n = 32) => Uint8Array.from({ length: n }, (_, i) => (fill + i * 7) & 0xff);
const le64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};
const hex = (b) => Buffer.from(b).toString("hex");

const cases = [
  { name: "typical order", owner: bytes(1), buyMint: bytes(50), nonce: 7n, minReceive: 24_190_000n, salt: bytes(200) },
  { name: "zero nonce and minimum 1", owner: bytes(9), buyMint: bytes(90), nonce: 0n, minReceive: 1n, salt: bytes(0) },
  { name: "u64 maximum values", owner: bytes(33), buyMint: bytes(66), nonce: (1n << 64n) - 1n, minReceive: (1n << 64n) - 1n, salt: bytes(255) },
  { name: "all-zero owner (system program shape)", owner: new Uint8Array(32), buyMint: bytes(5), nonce: 1n, minReceive: 1_000_000n, salt: bytes(17) },
];

const vectors = cases.map((c) => {
  const pre = Buffer.concat([c.owner, le64(c.nonce), c.buyMint, le64(c.minReceive), c.salt]);
  return {
    name: c.name,
    owner: base58(c.owner),
    buy_mint: base58(c.buyMint),
    nonce: c.nonce.toString(),
    min_receive: c.minReceive.toString(),
    salt_hex: hex(c.salt),
    preimage_hex: hex(pre),
    commitment_hex: createHash("sha256").update(pre).digest("hex"),
  };
});

mkdirSync(new URL("../vectors/", import.meta.url), { recursive: true });
writeFileSync(new URL("../vectors/vectors.json", import.meta.url), JSON.stringify({ version: 1, commitment: vectors }, null, 2) + "\n");
console.log(`wrote vectors/vectors.json (${vectors.length} commitment cases)`);
