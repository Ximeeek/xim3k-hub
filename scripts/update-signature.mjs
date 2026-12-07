// Independent release preflight; runtime trust remains the native Tauri verifier.
import { createHash, createPublicKey, verify } from "node:crypto";

export function verifyUpdateSignature(bytes, encodedSignature, encodedPublicKey) {
  const keyLines = Buffer.from(encodedPublicKey.trim(), "base64").toString("utf8").trim().split(/\r?\n/);
  const sigLines = Buffer.from(encodedSignature.trim(), "base64").toString("utf8").trim().split(/\r?\n/);
  if (keyLines.length !== 2 || sigLines.length !== 4 || !keyLines[0].startsWith("untrusted comment:") ||
      !sigLines[0].startsWith("untrusted comment:") || !sigLines[2].startsWith("trusted comment: "))
    throw new Error("Malformed updater signing metadata.");
  const key = Buffer.from(keyLines[1], "base64");
  const signature = Buffer.from(sigLines[1], "base64");
  const globalSignature = Buffer.from(sigLines[3], "base64");
  if (key.length !== 42 || signature.length !== 74 || globalSignature.length !== 64 ||
      !["Ed", "ED"].includes(key.subarray(0, 2).toString()) ||
      !key.subarray(2, 10).equals(signature.subarray(2, 10))) throw new Error("Updater signing key does not match.");
  const algorithm = signature.subarray(0, 2).toString();
  if (!["Ed", "ED"].includes(algorithm)) throw new Error("Unsupported updater signature.");
  const publicKey = createPublicKey({ format: "der", type: "spki",
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), key.subarray(10)]) });
  const message = algorithm === "ED" ? createHash("blake2b512").update(bytes).digest() : bytes;
  const primary = signature.subarray(10);
  const trusted = Buffer.concat([primary, Buffer.from(sigLines[2].slice(17))]);
  if (!verify(null, message, publicKey, primary) || !verify(null, trusted, publicKey, globalSignature))
    throw new Error("Updater artifact signature verification failed.");
  return true;
}
