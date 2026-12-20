# Window layout, text rendering, and client setup

xim3k hub combines the spatial, dotted canvas, oversized typography and orange utility accents of [Vibe coding by Geex Arts](https://dribbble.com/shots/26632068-Vibe-coding) with the compact application navigation and clear local-workspace model of [OpenBot](https://openbot.run/).

This is an original interface, with its own geometric X mark and source identities. Reference artwork, logos, photographs and application source are not redistributed. The core palette pairs near-black charcoal with warm paper in the light theme and uses orange for utility accents. Source cards are functional launch points, installation state comes from the native backend, and no download statistics or successful operations are fabricated.

## Scope and accessibility

The layout sections below govern the Hub shell and client setup. Inside the
native Agents frame, check the conversation list, transcript and composer
independently at the minimum window size. Keep the composer reachable and
return keyboard focus to the trigger when a provider dialog closes.

Honor **Full motion**, **Follow system** and **Reduced motion**. Keep status
text readable without animation. Preserve focus, expansion and scroll position
during rescans. Announce progress through a polite status region and reserve
alerts for actionable failures. See the [original motion research](MOTION-RESEARCH.md).

## Scroll containment

The document itself does not scroll. The titlebar and workspace header keep their positions; the main content owns page scrolling. The sidebar can scroll independently when its contents exceed the available height. CSS hides the native scrollbar chrome across the application, including dialogs, code blocks, and client setup panes. Wheel, trackpad, touch, and keyboard scrolling remain native.

Do not replace the content scrollers with `overflow: hidden`: that would make longer activity lists, client lists, and settings unreachable. The native window minimum is a separate guard against unsupported compact desktop layouts; it must not be used as a substitute for accessible overflow handling.

## Stable client setup tabs

Automatic and manual setup share a bounded, responsive viewport. They stay mounted after their first use, so each retains its scroll position and manual export format. Manual export generation remains lazy until that tab is opened. Inactive panes are both `inert` and `aria-hidden`, preventing hidden controls from receiving keyboard focus. Per-instance tab IDs keep page and dialog controls distinct.

Arrow keys, Home, and End switch tabs. An inline link moves focus to the destination tab before its old pane becomes inert. Full motion adds an opacity entrance and tab-color transitions; reduced motion suppresses them. Pane changes do not alter the container height or move subsequent content.

## Small text

Existing font sizes, font families, and weights are unchanged. Native browser text rendering replaces forced grayscale antialiasing and the inherited `optimizeLegibility` override. Entrance animations use a backwards fill, releasing their opacity effect and possible compositor surface once they finish. Whole-page transforms are not introduced.

These changes remove application-controlled causes of soft resting text. They cannot promise identical rasterization across every Windows scaling factor, display, GPU, WebView build, or remote-desktop session.

## Client actions and labels

`ADP` is the short visible label for the existing integration surface previously displayed as `IDE`. Its accessible name and tooltip expand to “Agentic Development Platform integration.” Internal client detection and export formats retain their existing identifiers.

Each enrolled client offers **Disconnect**, separately from **Undo last connection**. An inline confirmation explains that only unchanged hub-managed entries are eligible for removal, user edits and other settings are retained, and automatic additions stop. Cancel and Escape return focus to the trigger. After confirmation, focus remains on the card's Details control; refreshes retain card ordering. Retained entries produce attention feedback, and a refused write leaves the action available.

The native implementation, not frontend state or display labels, establishes ownership and enforces configuration safety.

## Verification boundary

After `npm run build`, `node scripts/client-layout-smoke.mjs` launches Chromium against the built production frontend with explicitly mocked Tauri IPC. It does not inspect or modify a real AI client configuration. Its checks cover bounded geometry and hidden scrollbar chrome at 1420×920, 1100×760, and 1000×700; working wheel scrolling with fixed headers; ADP labels; stable setup panes, focus, export state, and reduced motion; disconnect confirmation and exact client targeting; retained-edit and refused-write feedback; and released animation effects at rest.

Native packaging, resize limits, configuration mutation, and updater behavior require the separate packaged application and backend checks. The browser fixture is not evidence that those native operations succeeded.
