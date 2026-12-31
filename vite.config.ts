import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { execFileSync } from "node:child_process";

function git(...args: string[]) {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore","pipe","ignore"] }).trim();
  } catch { return undefined; }
}
const commit = git("rev-parse","HEAD");
const status = git("status","--porcelain");
const tag = process.env.RELEASE_TAG;
const release = commit && tag && /^v\d+\.\d+\.\d+$/.test(tag) &&
  git("rev-parse", "refs/tags/" + tag + "^{commit}") === commit;
if (tag && !release) throw Error("Release tag does not match the checkout");
const buildInfo = {
  commit, commitShort: commit?.slice(0,12),
  branch: release ? tag : git("symbolic-ref","--short","-q","HEAD") || git("describe","--tags","--exact-match"),
  buildDate: new Date().toISOString(),
  channel: status == null ? "unknown" : status ? "dirty" : release ? "release" : "development",
  platform: process.platform + " " + process.arch,
  libreChat: "5ced58ed657d322aa3809b69e16ab506de921392",
};

export default defineConfig({
  define: { __HUB_BUILD__: JSON.stringify(buildInfo) },
  plugins: [react()],
  clearScreen: false,
  test: { include: ["src/**/*.test.{ts,tsx}", "scripts/librechat-overlay.test.mjs"] },
  server: {
    host: "127.0.0.1", port: 1420, strictPort: true,
    // Rust build outputs, downloaded MCP dependencies and isolated WebViews can
    // contain hundreds of thousands of files. They are not frontend sources.
    watch: { ignored: ["**/src-tauri/**", "**/.test-data/**", "**/artifacts/**"] },
  },
  envPrefix: ["VITE_", "TAURI_ENV_*"],
  build: {
    target:
      process.env.TAURI_ENV_PLATFORM === "windows" ? "chrome105" : "safari13",
  },
});
