// Run from the tagged checkout. Fetch without a GitHub token or local build files.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { verifyUpdateSignature } from "./update-signature.mjs";

const { version, plugins } = JSON.parse(await readFile("src-tauri/tauri.conf.json", "utf8"));
assert.match(version, /^\d+\.\d+\.\d+$/);
const base = "https://github.com/Ximeeek/xim3k-hub/releases/";
const prefix = base + "download/v" + version + "/";
const name = "xim3k-hub_" + version + "_x64-setup.exe";
async function get(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(120000), cache: "no-store" });
  assert.equal(res.status, 200, url + " returned " + res.status);
  return Buffer.from(await res.arrayBuffer());
}
const manifest = await get(base + "latest/download/latest.json");
const update = JSON.parse(manifest);
assert.equal(update.version, version);
const entry = update.platforms["windows-x86_64"];
assert.equal(entry.url, prefix + name);
const files = new Map([["latest.json", manifest]]);
for (const asset of [name, name + ".sig", "build-manifest.json"]) {
  files.set(asset, await get(prefix + asset));
}
const bytes = files.get(name);
assert.equal(bytes.subarray(0, 2).toString(), "MZ");
assert.equal(files.get(name + ".sig").toString().trim(), entry.signature);
verifyUpdateSignature(bytes, entry.signature, plugins.updater.pubkey);
const sums = (await get(prefix + "SHA256SUMS.txt")).toString().trim().split(/\r?\n/);
const hash = data => createHash("sha256").update(data).digest("hex");
for (const [file, data] of files) assert(sums.includes(hash(data) + "  " + file), file);
const report = JSON.parse(files.get("build-manifest.json"));
assert.equal(report.version, version);
assert.equal(report.size, bytes.length);
assert.equal(report.sha256, hash(bytes));
console.log(JSON.stringify({version, url: entry.url, size: bytes.length, sha256: hash(bytes),
  updaterSignatureVerified: true, checksumsVerified: files.size}));
