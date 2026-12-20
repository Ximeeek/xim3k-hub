import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { applyOverlay, overlayHash, writeClientStyles } from "./librechat-overlay.mjs";
import { finishGeneratedTree, inventoryBytes, lockLibreChatBuild, managedDirectory, prepareOutputCache,
  publishOutput, readGeneratedTree, recoverOutput } from "./librechat-build-output.mjs";

const revision = "5ced58ed657d322aa3809b69e16ab506de921392";
const project = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const output = join(project, "public", "librechat");
const testData = join(project, ".test-data");
const cache = join(testData, "xim3k-librechat-build-v1");
const transport = new URL("./librechat-transport.js", import.meta.url);

async function inventory() {
  const folders = (await readdir(testData, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  })).filter((entry) => entry.isDirectory() && /^xim3k-librechat-[a-f0-9]{12}-[a-f0-9]{16}$/.test(entry.name));
  const rows = [
    { path: output, kind: "published assets" },
    { path: cache, kind: "managed workspace and output recovery" },
    ...folders.map(({ name }) => ({ path: join(testData, name), kind: "legacy workspace (preserved)" })),
  ];
  for (const row of rows) console.log(JSON.stringify({ kind: row.kind, path: relative(project, row.path), bytes: await inventoryBytes(row.path) }));
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
}

async function sourceCheckout() {
  const supplied = process.env.XIM3K_LIBRECHAT_SOURCE;
  const source = supplied || join(tmpdir(), "xim3k-librechat-" + revision);
  if (!existsSync(join(source, ".git"))) {
    if (supplied) throw new Error("The supplied LibreChat source must be a Git checkout.");
    await mkdir(source, { recursive: true });
    git("-C", source, "init");
    git("-C", source, "remote", "add", "origin", "https://github.com/LibreChat-AI/LibreChat.git");
    git("-C", source, "sparse-checkout", "set", "client", "packages/data-provider", "packages/client", "packages/chat", "scripts");
  }
  let checkedOut;
  try { checkedOut = git("-C", source, "rev-parse", "--quiet", "--verify", "HEAD"); }
  catch { /* The cache was initialized without a checkout. */ }
  if (checkedOut !== revision) {
    if (supplied) throw new Error("The supplied LibreChat source must be at " + revision + ".");
    git("-C", source, "fetch", "--depth", "1", "--filter=blob:none", "origin", revision);
    git("-C", source, "checkout", "--detach", "FETCH_HEAD");
  }
  return source;
}

async function buildClient(fingerprint, workspace, dist) {
  const existing = await managedDirectory(workspace);
  const built = join(workspace, ".xim3k-built");
  if (existing && await readFile(built, "utf8").catch(() => "") === fingerprint &&
      existsSync(join(dist, "index.html"))) return;
  const prepared = join(workspace, ".xim3k-prepared");
  if (await readFile(prepared, "utf8").catch(() => "") !== fingerprint) {
    const source = await sourceCheckout();
    // Incomplete overlay writes cannot serve as input to a second patch.
    if (existing) await rm(workspace, { recursive: true });
    await cp(source, workspace, {
      recursive: true,
      filter: (file) => !relative(source, file).split(/[\\/]/).some((part) =>
        [".git", "node_modules", "dist"].includes(part)),
    });
    await applyOverlay(workspace);
    await writeFile(prepared, fingerprint);
  }
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error("Run this command through npm run build:librechat.");
  const run = (cwd, ...args) => execFileSync(process.execPath, [npm, ...args], { cwd, stdio: "inherit" });
  run(workspace, "ci", "--ignore-scripts");
  for (const packageDir of ["packages/data-provider", "packages/client", "packages/chat", "client"]) {
    run(join(workspace, packageDir), "run", "build");
    if (packageDir === "packages/client") await writeClientStyles(workspace);
  }
  await writeFile(built, fingerprint);
}

async function build() {
  await prepareOutputCache(cache);
  await recoverOutput(cache, output);
  const fingerprint = await overlayHash();
  const stamp = "<!-- LibreChat " + revision + " overlay " + fingerprint + " -->";
  const transportBytes = await readFile(transport);
  if (!process.argv.includes("--refresh") && await readGeneratedTree(output, stamp) &&
      transportBytes.equals(await readFile(join(output, "xim3k-transport.js")))) return;

  const workspace = join(cache, "workspace-" + fingerprint);
  const dist = join(workspace, "client", "dist");
  await buildClient(fingerprint, workspace, dist);

  // Keep the upstream entry and module preloads. Omit hosted boot scripts and
  // service workers from the embedded desktop WebView.
  const upstream = await readFile(join(dist, "index.html"), "utf8");
  const html = upstream
    .replace('<base href="/" />', '<base href="/librechat/" /><script src="./xim3k-transport.js"></script>')
    .replace(/<script\b(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<script\b[^>]*\bsrc=["'][^"']*(?:registerSW|sw-heal)\.js["'][^>]*><\/script>/gi, "")
    .replace(/<link\b[^>]*\brel=["']manifest["'][^>]*>/gi, "");
  if (!html.includes('/librechat/') || !html.includes('type="module"')) {
    throw new Error("Unrecognized LibreChat entry HTML.");
  }
  const stage = join(cache, "staged-output");
  if (await managedDirectory(stage)) await rm(stage, { recursive: true });
  await cp(dist, stage, {
    recursive: true,
    filter: (file) => !/^(?:index\.html|manifest\.webmanifest|registerSW\.js|sw(?:-heal)?\.js|workbox-.*\.js)$|\.(?:br|gz|map)$/i.test(basename(file)),
  });
  await writeFile(join(stage, "xim3k-transport.js"), transportBytes);
  await finishGeneratedTree(stage, html + "\n" + stamp + "\n");
  await publishOutput(cache, stage, output);

  // The published assets and one recovery copy are independent of workspaces.
  // Limit cleanup to workspace names created inside this owned cache.
  for (const entry of await readdir(cache, { withFileTypes: true })) {
    if (entry.isDirectory() && /^workspace-[a-f0-9]{64}$/.test(entry.name) && join(cache, entry.name) !== workspace) {
      const previous = join(cache, entry.name);
      if (await managedDirectory(previous) &&
          await readFile(join(previous, ".xim3k-prepared"), "utf8").catch(() => "") === entry.name.slice("workspace-".length)) {
        await rm(previous, { recursive: true });
      }
    }
  }
}

if (process.argv.includes("--inventory")) {
  await inventory();
} else {
  const unlock = await lockLibreChatBuild(project);
  try { await build(); }
  finally { unlock(); }
}
