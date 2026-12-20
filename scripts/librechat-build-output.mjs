import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export async function lockLibreChatBuild(project) {
  // The OS releases the lock even if a build process is killed. Bind only on
  // loopback and never connect to the port or send any build data over it.
  const projectPath = await realpath(project);
  const key = createHash("sha256").update(process.platform === "win32" ? projectPath.toLowerCase() : projectPath).digest();
  const address = { host: "127.0.0.1", port: 49152 + key.readUInt16BE() % 16384 };
  const server = createServer((socket) => socket.destroy());
  const deadline = Date.now() + 10 * 60_000;
  for (;;) {
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(address, () => { server.off("error", reject); resolve(); });
      });
      return () => server.close();
    } catch (error) {
      if (error.code !== "EADDRINUSE" || Date.now() >= deadline) throw error;
      await delay(500);
    }
  }
}

const ownership = "xim3k Hub LibreChat build cache v1\n";
const buildMarker = /\n<!-- xim3k generated tree ([a-f0-9]{64}) -->\n$/;

export async function prepareOutputCache(root) {
  await mkdir(root, { recursive: true });
  if (await realpath(root) !== root) throw new Error("Unrecognized LibreChat build cache path.");
  const owner = join(root, ".xim3k-build-cache");
  if (!(await readdir(root)).length) await writeFile(owner, ownership, { flag: "wx" });
  if (!(await lstat(owner)).isFile() || await readFile(owner, "utf8") !== ownership) {
    throw new Error("Unrecognized LibreChat build cache.");
  }
}

export async function managedDirectory(path) {
  const entry = await lstat(path).catch((error) => { if (error.code !== "ENOENT") throw error; });
  if (!entry) return false;
  if (!entry.isDirectory() || await realpath(path) !== path) {
    throw new Error("Unexpected LibreChat build directory: " + path);
  }
  return true;
}

async function treeFiles(root, folder = root) {
  const files = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) files.push(...await treeFiles(root, path));
    else if (entry.isFile()) files.push(relative(root, path).replaceAll("\\", "/"));
    else throw new Error("Unexpected entry in generated LibreChat assets.");
  }
  return files;
}

async function treeDigest(root, files, html) {
  const hash = createHash("sha256").update(html);
  for (const file of files.sort()) {
    if (file === "index.html") continue;
    const data = await readFile(join(root, file));
    hash.update(JSON.stringify([file, data.length])).update(data);
  }
  return hash.digest("hex");
}

export async function readGeneratedTree(root, stamp = "") {
  try {
    const html = await readFile(join(root, "index.html"), "utf8");
    const marker = buildMarker.exec(html);
    return Boolean(marker && html.includes(stamp) &&
      marker[1] === await treeDigest(root, await treeFiles(root), html.slice(0, marker.index)));
  } catch {
    return false;
  }
}

export async function finishGeneratedTree(root, html) {
  const files = await treeFiles(root);
  const localFiles = new Set(files);
  for (const match of html.matchAll(/<(?:script|link)\b[^>]*\b(?:src|href)=["']([^"']+)["']/gi)) {
    const url = new URL(match[1], "https://local.invalid/librechat/");
    if (url.origin !== "https://local.invalid" || !url.pathname.startsWith("/librechat/")) continue;
    const file = decodeURIComponent(url.pathname.slice("/librechat/".length));
    if (!localFiles.has(file)) throw new Error("Missing LibreChat entry asset: " + file);
  }
  const digest = await treeDigest(root, files, html);
  await writeFile(join(root, "index.html"), html + "\n<!-- xim3k generated tree " + digest + " -->\n");
}

export async function recoverOutput(root, output) {
  const pending = join(root, "previous-pending");
  if (!await managedDirectory(pending)) return;
  if (!await managedDirectory(output)) {
    await managedDirectory(dirname(output));
    await rename(pending, output);
  } else if (await readGeneratedTree(pending)) {
    const previous = join(root, "previous-output");
    if (await managedDirectory(previous)) {
      if (await readGeneratedTree(previous)) await rm(previous, { recursive: true });
      else await preserveOutput(root, previous);
    }
    await rename(pending, previous);
  } else {
    await preserveOutput(root, pending);
  }
}

async function preserveOutput(root, source) {
  const preserved = join(root, "preserved-" + randomUUID());
  await rename(source, preserved);
  console.log("Preserved existing LibreChat assets at " + preserved);
}

export async function publishOutput(root, stage, output) {
  await mkdir(dirname(output), { recursive: true });
  await managedDirectory(dirname(output));
  await managedDirectory(stage);
  const pending = join(root, "previous-pending");
  if (await managedDirectory(output)) await rename(output, pending);
  try {
    await rename(stage, output);
  } catch (error) {
    await recoverOutput(root, output);
    throw error;
  }
  await recoverOutput(root, output);
}

export async function inventoryBytes(folder) {
  const entries = await readdir(folder, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  let bytes = 0;
  for (const entry of entries) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) bytes += await inventoryBytes(path);
    else if (entry.isFile()) bytes += (await stat(path)).size;
  }
  return bytes;
}

