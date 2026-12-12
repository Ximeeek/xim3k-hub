import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
export default defineConfig({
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
