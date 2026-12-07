import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { verifyUpdateSignature } from "./update-signature.mjs";

function fixture() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const keyId = randomBytes(8);
  const keyBytes = Buffer.concat([Buffer.from("Ed"), keyId, publicKey.export({ format: "der", type: "spki" }).subarray(-32)]);
  const bytes = Buffer.from("An isolated production installer fixture.");
  const primary = sign(null, createHash("blake2b512").update(bytes).digest(), privateKey);
  const trusted = "timestamp:1234567890\tfile:fixture.exe";
  const global = sign(null, Buffer.concat([primary, Buffer.from(trusted)]), privateKey);
  const key = Buffer.from(`untrusted comment: test public key\n${keyBytes.toString("base64")}\n`).toString("base64");
  const signature = Buffer.from(`untrusted comment: test signature\n${Buffer.concat([Buffer.from("ED"), keyId, primary]).toString("base64")}\ntrusted comment: ${trusted}\n${global.toString("base64")}\n`).toString("base64");
  return { bytes, signature, key };
}
test("accepts a valid Tauri-format minisign artifact", () => {
  const { bytes, signature, key } = fixture();
  assert.equal(verifyUpdateSignature(bytes, signature, key), true);
});
test("rejects a modified installer", () => {
  const { bytes, signature, key } = fixture(); bytes[0] ^= 1;
  assert.throws(() => verifyUpdateSignature(bytes, signature, key), /verification failed/);
});
test("rejects another signing identity", () => {
  const { bytes, signature } = fixture();
  assert.throws(() => verifyUpdateSignature(bytes, signature, fixture().key), /does not match/);
});
test("rejects altered trusted metadata", () => {
  const { bytes, signature, key } = fixture();
  const changed = Buffer.from(Buffer.from(signature, "base64").toString().replace("timestamp:1234567890", "timestamp:1234567891")).toString("base64");
  assert.throws(() => verifyUpdateSignature(bytes, changed, key), /verification failed/);
});
test("rejects truncated signing metadata", () => {
  const { bytes, key } = fixture();
  assert.throws(() => verifyUpdateSignature(bytes, "broken", key));
});
