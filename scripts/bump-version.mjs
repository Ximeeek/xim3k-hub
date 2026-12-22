import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";

const next = process.argv[2];
assert.match(next || "", /^\d+\.\d+\.\d+$/, "Usage: node scripts/bump-version.mjs <stable-semver>");
const metadata = JSON.parse(await readFile("package.json", "utf8"));
const previous = metadata.version;
const before = previous.split(".").map(Number);
const after = next.split(".").map(Number);
assert.ok(after[0] > before[0] || after[0] === before[0] && (after[1] > before[1] || after[1] === before[1] && after[2] > before[2]), "The new stable version must increase.");
const lock = JSON.parse(await readFile("package-lock.json", "utf8"));
const config = JSON.parse(await readFile("src-tauri/tauri.conf.json", "utf8"));
const cargo = await readFile("src-tauri/Cargo.toml", "utf8");
const cargoLock = (await readFile("src-tauri/Cargo.lock", "utf8")).replace(/\r\n/g, "\n");
assert.equal(config.version, previous);
assert.ok(cargo.includes(`version = "${previous}"`));
assert.ok(cargoLock.includes(`name = "xim3k-hub"\nversion = "${previous}"`));
metadata.version = next; lock.version = next; lock.packages[""].version = next; config.version = next;
// Validate every source first; then perform the bounded mechanical version bump.
await writeFile("package.json", `${JSON.stringify(metadata, null, 2)}\n`);
await writeFile("package-lock.json", `${JSON.stringify(lock, null, 2)}\n`);
await writeFile("src-tauri/tauri.conf.json", `${JSON.stringify(config, null, 2)}\n`);
await writeFile("src-tauri/Cargo.toml", cargo.replace(`version = "${previous}"`, `version = "${next}"`));
await writeFile("src-tauri/Cargo.lock", cargoLock.replace(`name = "xim3k-hub"\nversion = "${previous}"`, `name = "xim3k-hub"\nversion = "${next}"`));
console.log(`Version increased from ${previous} to ${next}. Run validation and publish a new signed release.`);
