# AI client logos

The client cards use recognizable product artwork bundled with the application. They do not fetch images at runtime, depend on a font glyph, or use generated approximations of brand marks.

SVG geometry comes from the product's public site or the attributed MIT-licensed LobeHub/Octicons collections. The VS Code and Zed PNGs are unchanged originals. The exact source URLs, retrieval date, original source SHA-256 hashes, and adaptations are recorded in [CLIENT-LOGO-SOURCES.json](CLIENT-LOGO-SOURCES.json). Source hashes identify the downloaded originals, before normalization.

## Presentation

SVGs are transparent monochrome masks, with their original vector paths retained. Unrelated favicon backgrounds, wordmarks, filters and excess padding were removed where necessary. Tile colors, optical sizing and spacing work with both the hub's near-black and light-paper themes, using muted product accents. Gemini uses a restrained gradient through the original mask. Raster files are scaled within their tiles without changing the source image bytes.

These are product identifiers, not hub branding or an endorsement. The upstream artwork and trademarks remain attributable to their respective owners. No affiliation or additional trademark rights are claimed.

## Product and host identity

`src/ClientMark.tsx` resolves the product prefix from the registry ID. For example, `cline-cursor` uses the Cline mark, `roo-vscode` uses Roo, and `vscode-insiders-legacy` uses VS Code. GitHub Copilot keeps its own mark. CLI, IDE, Desktop, channel and legacy variations share their product's artwork. Only unknown future products use the generic plug fallback.

When adding a product, add a local asset, record its source and any applicable license, add its product key to `ClientMark.tsx`, and set a tile treatment in `src/style.css`. Check the full card and compact connection dialog in the packaged WebView, including offline asset loading under its content security policy.

## Included notices

- [LobeHub icons MIT license](../public/third-party/LobeHub-icons-MIT.txt): Codex, Windsurf, Gemini, Roo Code and Devin vectors.
- [GitHub Octicons MIT license](../public/third-party/GitHub-Octicons-MIT.txt): Copilot vector.

Both notices ship with the frontend under `third-party/`. First-party artwork URLs identify their respective product owners; the MIT notices do not grant rights to unrelated brands.

## Validation for v0.2.1

Verified on Windows on 2026-12-07:

- All 12 existing frontend tests passed; TypeScript and the Vite production build passed.
- The Tauri Windows x64 release and NSIS installer built successfully.
- The packaged WebView decoded all 30 rendered logo instances across two sessions: 14 cards from local discovery and 16 from isolated fixture configurations. The fixture covers all 13 product families, including Cline and Roo hosted in Cursor and the separate VS Code destination.
- No JavaScript errors, failed logo requests or external image requests occurred during those sessions. All discovered client configuration files retained their original hashes, including absent files remaining absent. No connection or Undo operation was invoked.
- At the 1000 px minimum desktop width the client page had no horizontal overflow. The compact connection dialog used a 40 px tile with a proportional 24.8 px mark.
- Fresh screenshots include two views from local discovery, the complete brand list from explicitly isolated fixture configurations, and the compact connection dialog with those same test configurations. The release includes the screenshots and machine-readable WebView evidence.

This change does not modify the native configuration merge, backup, detection or Undo implementation. The earlier v0.2.0 backend/integration results remain recorded separately in [AI-CLIENT-VALIDATION.md](AI-CLIENT-VALIDATION.md); they were not rerun or represented as new logo-release results.
