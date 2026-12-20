# Motion and setup UX research

> **Historical implementation notes.** See the [current guide](UI-LAYOUT.md) for supported behavior.

Research date: **2026-12-07**. Scope: the existing React 19 / Tauri 2 desktop application, especially automatic client setup, installation feedback, and window chrome. This is a design and engineering reference; the verification checklist below is not a claim that those checks have already passed.

## Decision

### v0.4.0 follow-up: explicit motion preference

The original implementation made every spinner static when Windows reported
`prefers-reduced-motion: reduce`. The follow-up adds a saved application choice:
**Full motion**, **Follow system**, or **Reduced motion**. Full motion is the
default for this release in response to the requested visible loading indicators;
it is an explicit application override rather than an assertion that the operating
system has no reduced-motion preference. Follow system resolves the media query
live. Reduced motion removes spatial movement, rotation and progress highlights,
while retaining operation text and measured progress.

Navigation uses a short opacity transition. It deliberately avoids transforming
the main content container: a transformed ancestor would change the containing
block of its fixed transfer tray. Measured progress is interpolated monotonically
between backend events; a separate transform-based highlight keeps quiet phases
visibly active. The highlight does not represent extra downloaded bytes. The fill
is capped below completion until the native command confirms success, then finishes
before the busy controls disappear. No fake completion or byte count is generated.

The ambiguous request about window startup was withdrawn; native visibility,
autostart and window-opening behavior were left unchanged.

Use a small, shared CSS motion vocabulary. Keep familiar content stationary while background work completes. Animate a control's response or a short-lived overlay only when that helps explain a change. Do not introduce a motion dependency for simple fades, presses, chevrons, or busy indicators. Retain the existing visual identity.

The most valuable improvement to automatic setup is stable layout and state, rather than a more elaborate transition. Existing results should stay mounted and readable during a rescan; progress and completion should occupy predictable space.

## Baseline observations

These observations describe the source inspected at the beginning of this change, based on commit `5013632202e3413bc5750304962aee203b609959`:

| Location | Observed behavior | Consequence and implementation direction |
| --- | --- | --- |
| `src/style.css`, `.spin` and the global reduced-motion media query | The spinner repeats indefinitely normally, but the reduced-motion override sets every animation to `0.01ms` and one iteration. | A static spinner can be the direct result of the OS/browser preference. Confirm the active media query before calling it a rendering failure. Supply persistent busy text and accessible status in either mode. |
| `src/style.css`, `toast-in` | The keyframes change `bottom`. | Use an opacity/transform transition so the toast's layout anchor stays fixed. |
| `src/style.css`, `.card-progress > div` | Determinate progress transitions `width`. | Prefer a fixed-size track and `scaleX()` fill. Reserve the track's space before work starts. |
| `src/Clients.tsx`, scan effect | A scope change clears `scan`; a fresh loading block takes the previous result's place. | Preserve current results while a new scan runs. Ignore stale request results and avoid resetting expansion, focus, or scrolling as incidental feedback. |
| `src/Clients.tsx`, result/error/notice rendering | Feedback can insert additional blocks above actionable cards. | Put routine feedback in a reserved status region. Keep detailed errors available without moving the currently operated control. |
| `src-tauri/tauri.conf.json` | The window uses normal native decorations. | A custom title bar requires real window controls and explicit Tauri capabilities; replacing only its appearance is incomplete. |

These are source-level findings. They do not establish which Windows accessibility preference was active in the supplied screenshot, or prove frame pacing on every GPU/WebView version.

## Standards and what they actually require

**Accessible motion.** WCAG 2.3.3 is a Level AAA success criterion concerning animation triggered by interactions; nonessential motion must be disableable. It is not a general ban on every animation. Respect `prefers-reduced-motion`, remove spatial entrance/hover movement in that mode, and let the interface remain understandable with all animation disabled. W3C also distinguishes essential movement from decorative motion. [S1]

**Status without focus theft.** WCAG 4.1.3, Level AA, addresses status messages being available to assistive technology without receiving focus. Use one concise `role="status"` / polite live region for progress and success, and an appropriate alert for actionable failure. Do not announce every downloaded byte or make a screen reader repeatedly read the whole client list. Use `aria-busy` on the region being updated, and retain the text label after a spinner stops. [S2, S3]

**Rendering cost.** web.dev recommends favoring `transform` and `opacity`, identifying layout/paint-triggering work, and using browser tooling to check compositing. These properties improve the opportunity for smooth composited animation; they are not an unconditional guarantee of GPU acceleration or zero work. Do not blanket-apply `will-change`: extra layers have costs. [S4]

**Product coherence.** Fluent 2 ties motion to relationships and feedback, recommends short natural durations, uses linear easing for constant-rate rotation, and recommends a quick fade rather than large sliding movement for top-level navigation. That fits a utility application better than repeated staggered card entrances. [S5]

**React identity.** State belongs to a component's position and identity. Stable keys and a stable component tree preserve client card state; changing keys or replacing the containing tree can reset it. Reordering cards after each scan can still move a focused control even if its key survives. Keep a stable display order as well as stable keys. [S6]

## Project motion specification

The following values are deliberate project defaults, not WCAG requirements or numbers mandated by Fluent. They fit within the ranges inspected in the animation skills and should be adjusted only after observing the actual WebView.

| Interaction | Duration | Easing / property | Reduced-motion behavior |
| --- | --- | --- | --- |
| Hover, focus-adjacent color, pressed feedback | 120ms | Named color/background properties; at most a subtle `scale(0.98)` for press | Keep immediate/color feedback; remove scale/translation |
| Chevron and small disclosure affordance | 180ms | `transform`, `cubic-bezier(0.23, 1, 0.32, 1)` | Switch state instantly |
| Dialog entry | 220ms | Opacity and a small, bounded translation/scale; same ease-out token | Immediate or short opacity-only change |
| Toast/status appearance | 180ms | Opacity/transform, fixed layout anchor; interruptible transition | Opacity or immediate replacement, no travel |
| Top-level page switch | 120–160ms maximum, only if useful | Short opacity change, never whole-page lateral travel | Immediate |
| Determinate progress | 160–200ms retargetable transition | `scaleX()` from the left; clamp 0–100% and never invent progress | Instant fill update |
| Indeterminate busy icon | 900–1000ms per turn | Continuous `transform: rotate(...)`, `linear` | Static meaningful indicator plus explicit busy text; no loss of state information |

Use shared duration/easing tokens rather than new local literals. Do not transition `all`. Hover movement belongs under `(hover: hover) and (pointer: fine)`. Avoid an entrance stagger for an existing client list that is merely refreshing. Controls must accept input immediately; an animation must never act as a delay before the action is available.

For a spinner rendered as an SVG, an inline-flex HTML wrapper is a useful compositing option. If the SVG itself rotates, specify its transform origin/box and test it in the packaged WebView. A wrapper is a practical heuristic from the inspected Vercel rule, not proof that every SVG animation is slow. [S7]

## Automatic setup and concurrent work

Reserve the status line and each operation button's minimum width. Keep the connected client's position, expanded details, focus, and scroll offset through a refresh. The initial empty scan can use a compact loading placeholder; subsequent scans should use stale-but-visible results with a clear scanning state. Do not claim a successful connection before the backend confirms it.

Installation state belongs to each MCP. One download starting must not disable unrelated tool buttons or replace all cards. Label the real phase, such as preparing, downloading, verifying, or installing; show a percentage only when a meaningful total exists. Use a task count or queue summary without moving the collection. An intentional uninstall should identify the tool, communicate relevant connection effects, and expose failures without hiding the remaining successful work.

Test the exact incremental sequence: install A, connect A, install B, connect again, reconnect with no changes. Existing A and unrelated settings must survive; the no-op reconnect must not create duplicate entries or unnecessary changes. Animation cannot conceal an incorrect merge, stale state, or failed write.

## Custom title bar constraints

Tauri's documented pattern disables native decorations and adds an explicit draggable region and separate window controls. The `data-tauri-drag-region` attribute applies to the relevant hit-tested element, not automatically to arbitrary nested children. Do not place clickable controls inside an effective drag target. Grant only the window operations the controls actually use. [S8]

The replacement must include genuine buttons with accessible names, visible keyboard focus, a maximize/restore state, and sufficient hit areas. Verify drag, double-click behavior, minimize, maximize/restore, close, resize, and the Windows system menu behavior that the implementation supports. Check maximized and restored states and DPI scaling. Preserve platform-native controls on platforms that are not being implemented and tested. A visually integrated title bar does not by itself prove native feature parity.

## GitHub skill review

The four candidates below were fetched successfully as actual `SKILL.md` files at immutable revisions, rather than judged from search snippets. They were treated as third-party reference material: no installation scripts, helper programs, or embedded instructions were executed. No global skills were installed. The reviewed material was paraphrased; source licensing still applies to any future copying.

| Candidate and inspected revision | Useful contribution | Limits and decision |
| --- | --- | --- |
| `emilkowalski/skills`, `animate`, revision `f2a50de0df80919bea4a498af1c7d2b38bce5ebf` (repository commit dated 2026-12-02) [S9] | Purpose-first motion, consistent tokens, modest timing ranges, the cheapest fitting technique, interruptibility, reduced-motion and pointer handling. | Strongest focused implementation reference. Treat categorical statements such as never animating keyboard actions or always using custom curves as design opinions, not normative accessibility rules. Do not adopt its unrelated workflow/response instructions. |
| Same repository/revision, `review-animations`, including `STANDARDS.md` [S10] | A useful review lens for transitions, origins, duration, repeated actions, cohesion and performance checks. | Strong targeted review checklist. Claims about compositor behavior and particular library versions still require primary documentation and runtime measurement. Avoid applying its mandatory stagger or transform prescriptions where stationary content is clearer. |
| `vercel-labs/agent-skills`, `react-best-practices`, revision `5a37a6329fbad3666c3207392a6a7c0110e92efb` (2026-11-20), declared skill version `1.0.0`; relevant SVG-wrapper rule also read [S7] | Highlights render identity, effect dependencies, functional state updates, and an HTML wrapper for animated SVG. | Useful supporting React guidance. Next.js/server-specific rules do not apply to this Vite desktop UI. Its wrapper recommendation is a testable performance heuristic. Do not add SWR or another package merely to satisfy a broad checklist. |
| `anthropics/skills`, `frontend-design`, revision `c82f95bc9d46711013adb11f692bcd915f559ce0` (2026-12-04) [S11] | Restraint, functional motion, meaningful copy, keyboard focus, and critique against the actual brief. | Useful visual-review context, not a motion specification. Its broad redesign approach is inappropriate for a local polish request; preserve the existing palette, layout and established icon system. |

**Selection:** use the focused animation construction/review ideas and the relevant React rendering advice as references, checked against W3C, browser documentation, and Tauri. A new installed skill or animation library is not required to implement this scope. None of these skills establishes correctness of native configuration merging or download concurrency.

## Verification gates

1. Inspect computed animation values in both `no-preference` and `reduce` modes. In normal mode, compare the busy indicator's transform over multiple frames; in reduced mode, assert that the operation remains understandable without rotation.
2. Open automatic setup, expand a card, focus its connect button, connect, rescan and change the installed set. Assert stable card order, preserved focus where the control remains valid, no scroll reset, and no large layout displacement caused by routine status feedback.
3. Trigger two independent installs. Confirm both tasks make progress, unrelated controls remain usable, and failure of one does not clear the other's state. Repeat at constrained window size.
4. Exercise dialog focus entry, Tab/Shift+Tab containment, Escape dismissal where appropriate, and focus restoration. Inspect live announcements for completion and failure without moving focus to a toast.
5. Record representative packaged-WebView interactions and inspect animation/layout behavior under CPU load. Source inspection alone is insufficient to claim smoothness or frame-rate guarantees.
6. Exercise window controls and dragging in the real desktop window at supported DPI settings. A browser mock cannot establish native title-bar correctness.
7. Verify the install A/connect/install B/reconnect/no-op scenario and uninstall effects against isolated configuration fixtures. Never use personal client configurations as disposable test data.

## Sources

All sources were accessed on 2026-12-07. Repository dates above identify the inspected repository commit, not necessarily the last edit date of the individual skill.

- **S1:** W3C, WCAG 2.2 Understanding 2.3.3, Animation from Interactions: https://www.w3.org/WAI/WCAG22/Understanding/animation-from-interactions.html
- **S2:** W3C, WCAG 2.2 Understanding 4.1.3, Status Messages: https://www.w3.org/WAI/WCAG22/Understanding/status-messages.html
- **S3:** MDN, `prefers-reduced-motion` and `aria-busy`: https://developer.mozilla.org/en-US/docs/Web/CSS/@media/prefers-reduced-motion and https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Reference/Attributes/aria-busy
- **S4:** web.dev, How to create high-performance CSS animations: https://web.dev/articles/animations-guide
- **S5:** Microsoft Fluent 2, Motion: https://fluent2.microsoft.design/motion
- **S6:** React, Preserving and Resetting State: https://react.dev/learn/preserving-and-resetting-state
- **S7:** Vercel React Best Practices: https://github.com/vercel-labs/agent-skills/blob/5a37a6329fbad3666c3207392a6a7c0110e92efb/skills/react-best-practices/SKILL.md ; SVG wrapper rule: https://github.com/vercel-labs/agent-skills/blob/5a37a6329fbad3666c3207392a6a7c0110e92efb/skills/react-best-practices/rules/rendering-animate-svg-wrapper.md
- **S8:** Tauri 2, Window Customization: https://v2.tauri.app/learn/window-customization/
- **S9:** Animation construction skill: https://github.com/emilkowalski/skills/blob/f2a50de0df80919bea4a498af1c7d2b38bce5ebf/skills/animate/SKILL.md
- **S10:** Animation review skill: https://github.com/emilkowalski/skills/blob/f2a50de0df80919bea4a498af1c7d2b38bce5ebf/skills/review-animations/SKILL.md ; standards: https://github.com/emilkowalski/skills/blob/f2a50de0df80919bea4a498af1c7d2b38bce5ebf/skills/review-animations/STANDARDS.md
- **S11:** Frontend design skill: https://github.com/anthropics/skills/blob/c82f95bc9d46711013adb11f692bcd915f559ce0/skills/frontend-design/SKILL.md
