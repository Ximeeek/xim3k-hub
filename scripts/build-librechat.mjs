import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { applyOverlay, overlayHash, writeClientStyles } from "./librechat-overlay.mjs";

const revision = "5ced58ed657d322aa3809b69e16ab506de921392";
const output = fileURLToPath(new URL("../public/librechat/", import.meta.url));
const suppliedSource = process.env.XIM3K_LIBRECHAT_SOURCE;
const source = suppliedSource || join(tmpdir(), `xim3k-librechat-${revision}`);
const fingerprint = await overlayHash();
const patched = fileURLToPath(new URL(`../.test-data/xim3k-librechat-${revision.slice(0, 12)}-${fingerprint.slice(0, 16)}/`, import.meta.url));
const dist = join(patched, "client", "dist");
const built = join(patched, ".xim3k-built");
const entry = join(output, "index.html");
const transport = new URL("./librechat-transport.js", import.meta.url);
const stamp = `<!-- LibreChat ${revision} overlay ${fingerprint} -->`;

const existing = await readFile(entry, "utf8").catch(() => "");
if (existing.includes(stamp) && !process.argv.includes("--refresh")) {
  await cp(transport, join(output, "xim3k-transport.js"));
  process.exit(0);
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
}

if (!existsSync(join(source, ".git"))) {
  if (suppliedSource) throw new Error("The supplied LibreChat source must be a Git checkout.");
  await mkdir(source, { recursive: true });
  git("-C", source, "init");
  git("-C", source, "remote", "add", "origin", "https://github.com/LibreChat-AI/LibreChat.git");
  git("-C", source, "sparse-checkout", "set", "client", "packages/data-provider", "packages/client", "packages/chat", "scripts");
}
let checkedOut;
try { checkedOut = git("-C", source, "rev-parse", "--quiet", "--verify", "HEAD"); }
catch { /* The cache was initialized without a checkout. */ }
if (checkedOut !== revision) {
  if (suppliedSource) throw new Error(`The supplied LibreChat source must be at ${revision}.`);
  git("-C", source, "fetch", "--depth", "1", "--filter=blob:none", "origin", revision);
  git("-C", source, "checkout", "--detach", "FETCH_HEAD");
}

if (!existsSync(built) || !existsSync(join(dist, "index.html"))) {
  const prepared = join(patched, ".xim3k-prepared");
  if (!existsSync(prepared)) {
    await cp(source, patched, {
      recursive: true,
      filter: (file) => !relative(source, file).split(/[\\/]/).some((part) =>
        [".git", "node_modules", "dist"].includes(part)),
    });
    await applyOverlay(patched);
    await writeFile(prepared, fingerprint);
  }
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error("Run this command through npm run build:librechat.");
  const run = (cwd, ...args) => execFileSync(process.execPath, [npm, ...args], { cwd, stdio: "inherit" });
  run(patched, "ci", "--ignore-scripts");
  for (const workspace of ["packages/data-provider", "packages/client", "packages/chat", "client"]) {
    run(join(patched, workspace), "run", "build");
    if (workspace === "packages/client") await writeClientStyles(patched);
  }
  await writeFile(built, fingerprint);
}

// Keep the upstream entry and module preloads. Boot scripts for hosted login, telemetry and
// service workers are unnecessary inside the desktop WebView and deliberately excluded.
const upstream = await readFile(join(dist, "index.html"), "utf8");
const html = upstream
  .replace('<base href="/" />', '<base href="/librechat/" /><script src="./xim3k-transport.js"></script>')
  .replace(/<script\b(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/gi, "")
  .replace(/<script\b[^>]*\bsrc=["'][^"']*(?:registerSW|sw-heal)\.js["'][^>]*><\/script>/gi, "")
  .replace(/<link\b[^>]*\brel=["']manifest["'][^>]*>/gi, "");
if (!html.includes('/librechat/') || !html.includes('type="module"')) {
  throw new Error("Unrecognized LibreChat entry HTML.");
}
await cp(dist, output, {
  recursive: true,
  filter: (file) => !/^(?:index\.html|manifest\.webmanifest|registerSW\.js|sw(?:-heal)?\.js|workbox-.*\.js)$|\.(?:br|gz|map)$/i.test(basename(file)),
});
await cp(transport, join(output, "xim3k-transport.js"));
await writeFile(entry, html + "\n" + stamp + "\n");
