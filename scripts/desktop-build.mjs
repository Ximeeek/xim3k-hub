import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

// Rust embeds panic/source locations even when release debug symbols are stripped.
// Derive remaps at build time: never commit a developer's absolute directories.
const home = os.homedir();
const mappings = [
  [home, "/build/user"],
  [process.env.CARGO_HOME || path.join(home, ".cargo"), "/build/cargo"],
  [process.env.RUSTUP_HOME || path.join(home, ".rustup"), "/build/rustup"],
  [os.tmpdir(), "/build/tmp"],
  [process.cwd(), "/xim3k-hub"],
];
const inherited = process.env.CARGO_ENCODED_RUSTFLAGS?.split("\x1f")
  ?? (process.env.RUSTFLAGS || "").split(/\s+/).filter(Boolean);
const remaps = mappings.flatMap(([from, to]) =>
  [...new Set([from, from.replaceAll("\\", "/")])].map((variant) => `--remap-path-prefix=${variant}=${to}`));
const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
};
const target = option("--target") || process.env.CARGO_BUILD_TARGET || "x86_64-pc-windows-msvc";
const profile = args.includes("--debug") ? "debug" : option("--profile") || "release";
const targetDir = process.env.CARGO_TARGET_DIR
  ? path.resolve(process.env.CARGO_TARGET_DIR) : path.resolve("src-tauri/target");
const executable = path.join(targetDir, target, profile === "dev" ? "debug" : profile, "xim3k-hub.exe");
const result = spawnSync(process.execPath, ["node_modules/@tauri-apps/cli/tauri.js", "build", ...args], {
  stdio: "inherit",
  env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: [...inherited, ...remaps].join("\x1f") },
});
if (result.error || result.status !== 0) {
  console.error("Desktop packaging failed. No release should be published.");
  process.exit(result.status || 1);
}
// Check the file just built, including an isolated target directory. An older
// still-running executable must never accidentally stand in for the new build.
const check = spawnSync(process.execPath, ["scripts/privacy-check.mjs", executable], { stdio: "inherit" });
process.exit(check.status || (check.error ? 1 : 0));
