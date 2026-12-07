# Research source artwork

Updated **2026-12-07**. Source icons identify the services researched by the MCPs; they do not imply endorsement, ownership, or an official partnership. They are bundled locally. Rendering the application does not contact an image CDN or a search provider.

## Reddit

- Local file: `public/source-logos/reddit.png`.
- Source: Reddit's own static asset host, `https://www.redditstatic.com/shreddit/assets/favicon/192x192.png`.
- Retrieved as the original 192 × 192 PNG; no recoloring, tracing, or pixel edits.
- SHA-256: `925fe993dba774b69b734410aad20f58a2c95eccaf7f0662abcc2e61530e105c`.
- The familiar source artwork replaces the previous hand-drawn approximation. The orange badge is a surrounding application surface, not a change to the image.

## UnknownCheats

- Local file: `public/source-logos/unknowncheats.png`.
- Original represented site: `https://www.unknowncheats.me/`.
- Retrieval transport: Google's public favicon cache, `https://www.google.com/s2/favicons?domain=www.unknowncheats.me&sz=128`.
- The cache returned the source's **16 × 16** white UC mark, despite the requested 128px size. DuckDuckGo's independent favicon endpoint returned the same visible legacy mark at 16px. Neither result is described as a high-resolution asset.
- SHA-256 of the bundled original PNG: `71ff9b7ab4bd500aba02f3e3dd4621f78f7f371f1fc60ca4b8049af53e6e1051`.
- Direct attempts to read the site's home page and root/forum favicon or logo paths returned HTTP 403. A local public-HTML helper was unavailable. No personal browser session or credentials were used.
- The normal badge renders the original at its native 16px size, centered on a black surface. The larger details badge uses an integer 2× nearest-neighbor enlargement; it does not blur a small raster up to 46px or invent a replacement UC symbol.

## Rights and maintenance

These PNGs are third-party service identifiers, not MIT-licensed application artwork. Reddit and UnknownCheats retain the applicable rights and trademarks. This record establishes provenance, not a copyright license. Review the respective brand terms before broader redistribution; replace an asset if its owner requests removal or supplies approved artwork. Keep attribution/provenance when updating the files, and prefer a verified original higher-resolution UnknownCheats asset when one becomes publicly obtainable.

Other source badges retain the application's existing symbols. Existing AI-client icon attribution files remain under `public/third-party/`.
