import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { verifyUpdateSignature } from "./update-signature.mjs";
import { privacyFindings } from "./privacy-check.mjs";

const version = JSON.parse(await readFile("package.json", "utf8")).version;
const config = JSON.parse(await readFile("src-tauri/tauri.conf.json", "utf8"));
assert.equal(config.version, version, "Frontend and Tauri versions must match.");
assert.match(version, /^\d+\.\d+\.\d+$/, "Publish stable SemVer releases only.");
const bundle = path.resolve(process.argv[2] || "src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis");
const out = path.resolve(process.argv[3] || `artifacts/release-v${version}`);
const installers = (await readdir(bundle)).filter((name) => name.endsWith(".exe") && name.includes(`_${version}_`));
assert.equal(installers.length, 1, "Exactly one matching installer must exist.");
const source = path.join(bundle, installers[0]);
const signature = (await readFile(`${source}.sig`, "utf8")).trim();
const bytes = await readFile(source);
assert.deepEqual(privacyFindings(bytes), [], "Installer privacy gate failed.");
verifyUpdateSignature(bytes, signature, config.plugins.updater.pubkey);
await mkdir(out, { recursive: true });
const name = `xim3k-hub_${version}_x64-setup.exe`;
await copyFile(source, path.join(out, name));
await writeFile(path.join(out, `${name}.sig`), `${signature}\n`);
const manifest = {
  version, notes: `xim3k hub v${version}. See the GitHub release for validation and changes.`,
  pub_date: new Date().toISOString(),
  platforms: { "windows-x86_64": { signature,
    url: `https://github.com/Ximeeek/xim3k-hub/releases/download/v${version}/${name}` } },
};
await writeFile(path.join(out, "latest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
const sha256 = createHash("sha256").update(bytes).digest("hex");
await writeFile(path.join(out, "build-manifest.json"), `${JSON.stringify({ version, platform: "windows-x86_64", installer: name, size: bytes.length, sha256,
  updaterSignatureVerified: true, privateSigningKeyIncluded: false, authenticodeSigned: false }, null, 2)}\n`);
const checksums = [];
for (const file of await readdir(out)) {
  if (file === "SHA256SUMS.txt") continue;
  const data = await readFile(path.join(out, file));
  assert.deepEqual(privacyFindings(data), [], `Privacy gate failed for ${file}.`);
  checksums.push(`${createHash("sha256").update(data).digest("hex")}  ${file}`);
}
await writeFile(path.join(out, "SHA256SUMS.txt"), `${checksums.join("\n")}\n`);
console.log(JSON.stringify({ version, installer: name, size: bytes.length, sha256, signatureVerified: true, filesPrepared: checksums.length + 1 }, null, 2));
