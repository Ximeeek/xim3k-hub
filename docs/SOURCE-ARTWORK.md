# Research source artwork

Updated **2026-12-09**. Source icons identify the services researched by the MCPs; they do not imply endorsement, ownership, or an official partnership. They are bundled locally. Rendering the application does not contact an image CDN or a search provider.

## Reddit

- Local file: `public/source-logos/reddit.png`.
- Source: Reddit's own static asset host, `https://www.redditstatic.com/shreddit/assets/favicon/192x192.png`.
- Retrieved as the original 192 × 192 PNG; no recoloring, tracing, or pixel edits.
- SHA-256: `925fe993dba774b69b734410aad20f58a2c95eccaf7f0662abcc2e61530e105c`.
- The familiar source artwork replaces the previous hand-drawn approximation. The orange badge is a surrounding application surface, not a change to the image.

## UnknownCheats

- Displayed file: `public/source-logos/unknowncheats.svg`.
- Archived visual reference: `public/source-logos/unknowncheats.png`.
- Original represented site: `https://www.unknowncheats.me/`.
- Retrieval transport: Google's public favicon cache, `https://www.google.com/s2/favicons?domain=www.unknowncheats.me&sz=128`.
- The cache returned the source's **16 × 16** white UC mark, despite the requested 128px size. DuckDuckGo's independent favicon endpoint returned the same visible legacy mark at 16px. Neither result is described as a high-resolution asset.
- SHA-256 of the bundled original PNG: `71ff9b7ab4bd500aba02f3e3dd4621f78f7f371f1fc60ca4b8049af53e6e1051`.
- Direct attempts to read the site's home page and root/forum favicon or logo paths returned HTTP 403. A bounded recheck on 2026-12-07 of the official home page, forum directory and a legacy logo path returned 403; requesting a 256px public-cache favicon still returned 16px. No personal browser session or credentials were used.
- The displayed SVG is a **hub-drawn vector rendition**, based on the reference's interlocked italic UC monogram. It is not an official original vector, a recovered high-resolution image, an AI-generated asset, or a raster embedded inside SVG. The legacy favicon remains available as provenance but is not rendered by the application.
- The normal and details badges render vector paths at 29px and 43px, with ordinary antialiasing instead of nearest-neighbor enlargement. This removes the visible 16px raster blocks at larger sizes and Windows display scaling. Prefer an approved original higher-resolution/vector asset when obtainable.

## Stack Overflow

- Local file: `public/source-logos/stackoverflow.svg`.
- Source: the Stack Overflow mark distributed by Simple Icons, `https://raw.githubusercontent.com/simple-icons/simple-icons/develop/icons/stackoverflow.svg`.
- Retrieved 2026-12-08 as a 24 × 24 vector. The SVG paths are bundled unchanged; the surrounding warm badge belongs to the hub.
- SHA-256: `a074c44f111abcb2413908af449687304ab0d77e6dc579743aca2592f677e3d7`.
- Simple Icons distributes its icon collection under CC0-1.0: `https://github.com/simple-icons/simple-icons/blob/develop/LICENSE.md`. The source trademark remains Stack Overflow's. This vector is a community-distributed brand identifier, not a claim that Stack Overflow approved this app.

## Rights and maintenance

NVD, GitHub Advisories, and OSV.dev use original hub-drawn inline SVG symbols
in `src/SourceLogo.tsx`: a database, an advisory shield, and stacked package
layers. These are application artwork under the repository's MIT license,
not copies of the services' official logos. No external image request is made.

These source identifiers include original PNGs and the documented UC vector adaptation; they are not MIT-licensed application artwork. Reddit and UnknownCheats retain the applicable rights and trademarks. This record establishes provenance, not a copyright license. Review the respective brand terms before broader redistribution; replace an asset if its owner requests removal or supplies approved artwork. Keep attribution/provenance when updating the files, and prefer a verified original higher-resolution UnknownCheats asset when one becomes publicly obtainable.

Roblox Studio uses an inline tilted-square symbol in `src/SourceLogo.tsx`.

Other source badges retain the application's existing symbols. Existing AI-client icon attribution files remain under `public/third-party/`.
