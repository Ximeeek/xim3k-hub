# Agent controls and task budgets

## Set a limit

1. Choose a provider account. Open the **shield** to inspect the effective policy. The gauge next to it opens **Task budget**.
2. Select a reported-token target or enter a custom value. If a fresh account window exists, you can also cap the increase in **percentage points** (pp). Whichever limit Hub observes first wins. Off clears these two targets. Reserves and the separate stop-on-repeated-failures option can still apply.
3. For account settings, open **Usage & Budgets**, choose an account and open **Defaults & reserve**. Defaults apply to future tasks. A chat override takes priority for that chat. A reserve still applies to new tasks on the account. Already running tasks keep their original reserves.
4. During a task, inspect the live reading or expand a row in **Usage & Budgets**. Sort by reported tokens or start time and filter by account or active state. A live percentage limit requires a fresh reading for the original account window and keeps its starting baseline. If the window has reset, configure the next task instead. The rate in the task list is a lifetime average.
5. After a confirmed interruption, review the budget, then choose **Resume draft**. Edit and submit the new instruction yourself. No rollback occurs. An interrupted or disconnected task is never automatically replayed.

**Example** — Weekly usage starts at 25%. A 5 pp limit stops at 30% observed. Protecting 20 pp of weekly capacity imposes a separate ceiling of 80% used. The lower ceiling wins. Other apps or chats can move this shared reading and may trigger more than one protected task. Token totals come from individual managed turns. Hub does no quota-to-token conversion.

**Best effort.** The supervisor acts when a report arrives. An in-flight request can finish or overshoot before a stop takes effect. No provider billing cap, credits, reset, change of account, extra model call or paid fallback is requested by the guard. If a required fresh, unambiguous account window is unavailable, starting the protected turn is refused. Refresh usage or change the limit. Missing or stale updates during a run leave a gap in protection. A reset or backwards reading invalidates the baseline for that turn. No automatic rearming occurs.

Hub requests a stop once for the current root task and clears unsent follow-ups when the guard trips. **Stopping** waits for a terminal event. **Interrupted** requires specific provider evidence. A failed request, disconnection or 12 seconds without confirmation can produce **Stop unconfirmed**. Check the provider before resending. A later terminal event can settle the status. A task may complete naturally during a stop. An API request can continue remotely after local cancellation.

## Composer and requests

- **Permissions.** Modes are filtered by driver, with runtime checks for reviewer and edit modes. Codex Ask allows workspace writes and requests escalation. Codex Read-only disables escalation and network access. The workspace network option explicitly permits network access. Claude uses its CLI permission modes. ACP review applies to permission requests the agent actually sends and offers no OS sandbox. Full requires explicit confirmation. Text API connections cannot execute local tools. Keep existing project preferences in mind when starting a session.
- **References.** Drop files or folders in the marked chat surface or use the plus menu. Remove a chip to exclude it. A reference-only send uses “Use the attached local path references.” Hub sends original absolute paths as data to the local driver. It does not stage file bytes for references or grant read access. The CLI may still use remote inference. Local references are unavailable for text API connections. UNC, device paths, alternate streams, symlinks, junctions and reparse points including some OneDrive placeholders are rejected. Move or hydrate the original under a normal local directory if necessary. A missing reference fails validation.
- **Questions.** Answer each pending card or cancel. An answer goes to the pending request, independently of granting tool permission. “Answers sent” confirms a successful reply write. Provider acceptance may arrive later. Expired or resolved requests cannot be answered twice. Plain Markdown questions remain ordinary text. Secret prompts and URL elicitation have no interactive support. Supported structured forms are limited to required booleans and string enums.
- **Steer now** submits live input only on a compatible transport. An acknowledgement does not prove that the agent acted on the instruction. Check the conversation if delivery is unconfirmed. Hub never automatically retries an ambiguous steer.
- **Queue** schedules a new turn after completion. Move a queued item to the front or cancel it while unsent. **Interrupt & send** on Codex requests cancellation and waits for a terminal result before the next turn. Failure, disconnection and guard stops clear unsent work. Uploaded byte attachments require an ordinary turn. Questions have priority over new live input.

## What the numbers mean

- A task is a Hub-managed turn, identified by account, project, session, user message and adapter generation. Hub also records a provider thread when reported. Managed child sessions have a parent marker. No inferred external process tree or child cost roll-up is shown.
- Uncached input + cache reads + cache writes + output gives the reported total. Reasoning is a subset of output. Codex uses the first observed last-call breakdown on a resumed thread, then positive cumulative deltas. Earlier unobserved calls can be missing. Duplicate and backwards snapshots do not increase the count. Context size and character estimates never trip a task token budget.
- Cost uses Hub’s existing price table for a standard API equivalent when a matching model and counts exist. It excludes service-tier adjustments and is hidden above 200,000 total tokens. Multi-call totals cannot resolve exact per-request pricing tiers. Missing counters or unsupported cache breakdowns can display N/A. No receipt is an invoice.
- A forecast needs at least four increasing observations over two minutes, at least three percentage points of movement and a recent reading. A reset, large gap, stale reading or backwards clock invalidates it. The estimate assumes the observed rate continues. Hover over the window for reset time.
- The loop warning requires six matching failed tool calls or a two-step failure cycle within five minutes without a recognized successful edit. Success counts alone never trigger it. Coverage depends on tool IDs, errors and inputs. It cannot reliably identify progress in an opaque shell command or all long stalls. Stop on repeated failures is opt-in.
- **Preview PNG** shows a privacy-filtered receipt. Saving uses the native Windows dialog. The image omits message content, paths, account and task IDs, project names and model aliases. It retains provider type, time, effort and numbers. Exported images are ordinary local files. The encrypted Hub state retains about 200 recent task records, including completed receipts after disconnect. Recovery closes unresolved records without replaying the queue. External CLI histories remain subject to each CLI’s own policy.

## Provider evidence

Scope is this checkout on Windows. “Read verified” means a non-generating command returned data in the installed environment. “Fixture” means a simulated protocol or unit test. Adapter support is conditional on the installed agent reporting the relevant fields. No live paid turn, live cancellation or denial test was performed. A blank quota is unknown. A connection without an authoritative subscription snapshot has no account percentage guard.

| Driver / account | Account read and updates | Task telemetry and identity | Input and cancellation |
| --- | --- | --- | --- |
| Codex CLI 0.180.0, ChatGPT | Read verified for 300 and 10,080 minute windows. Uses the codex bucket, reset and ordinary usage flag when available. Rate-limit updates supported. | Thread and turn IDs, cumulative snapshots, cache and reasoning. Foreign thread events excluded. | Fixture verified questions, same-turn steer, queue and turn interrupt. Explicit interrupted completion required. |
| Codex API key | Subscription probe declines non-ChatGPT login. | Thread telemetry when available. | Same protocol subject to CLI support. No subscription allowance inferred. |
| Claude Code | Existing CLI read and rate-limit refresh. Session and weekly account windows when scoped, separate model and surface limits. API-key limits can be unavailable. | Session and turn stream, input, cache read/write, output and optional provider cost. | AskUserQuestion mapping and separate tool controls. Interrupt request is best effort. No native steer claim. |
| Antigravity / Gemini, agy 1.6.7 | CLI JSON read verified. Group quotas remain display-only without an authoritative account duration and mapping. Gemini API keys have no subscription mapping. | ACP session, usage reports when present. Context is separate. | Dedicated ACP adapter. Cancellation requires cancelled prompt result. No live form verification. |
| Grok | No account quota reader in this driver. | Shared ACP session and optional usage reports. | ACP permission review, limited elicitation, session cancel. |
| Cursor | Existing provider-specific read, unknown window scope. Unverified here. | Shared ACP session and optional reports. | ACP review and cancel. No native steer. |
| Kiro | No account reader. | Shared ACP session and optional reports. | ACP review and cancel. |
| fx | No account reader. | Shared ACP session and optional reports. | ACP review and cancel. |
| OpenCode 1.19.6 | Existing Go account integration when configured, no verified ordinary account window. | Session events and usage where available. | Session abort is best effort. No native steer or question claim. |
| Pi | No account reader. | RPC session and per-turn usage where reported. | Select and confirm extension requests, RPC steering and abort. Installed behavior unverified. |
| Muse | No passive quota reader. Session-only limits may arrive during work. | Provider session and turn, final report where available. | Turn interrupt is best effort. A final report is too late to stop the call. |
| Custom OpenAI-compatible API | No subscription read. | Local turn ID and optional final Chat Completions usage. | Text only, local request abort, remote stop unconfirmed. No live token enforcement or steering. |

Only Hub-managed roots are controllable. For all drivers, queue and receipts use local Hub state. No external history import, login-store scan or provider goal mutation is required by the task ledger. Identity protection uses the selected provider instance, sign-in invalidation and, when available, a hashed Codex account identifier. Out-of-band profile changes without an identity signal cannot be reliably detected.

### Reproduce a live budget edit on Windows

From the repository root, build the local executable and run the WebView test in PowerShell.

```powershell
npm run build
cargo build --locked --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol
$env:HUB_FIXTURE_FLOW = "live"
node scripts/agent-budget-smoke.mjs src-tauri/target/x86_64-pc-windows-msvc/debug/xim3k-hub.exe artifacts/check-live 1.25
```

The simulator starts weekly usage at 25%. At 27%, the test replaces a 5,000-token target with a five-point weekly limit. It checks that the original baseline is preserved, the task stops once at 30%, and the simulator confirms the interruption. The test uses an isolated data directory and synthetic drop events. Screenshots appear under `artifacts/check-live`. Other supported flows include `points`, `queue`, `replace` and `timeout`.

### Protocol references and design choices

The [Codex App Server](https://developers.openai.com/codex/app-server) and locally generated v2 schemas distinguish account windows, thread token reports, expected-turn steering, interruption and terminal status. The installed schemas include `thread/goal/set`, `thread/goal/get` and `thread/goal/updated`. A goal with `tokenBudget` has its own objective and continuation lifecycle. This release candidate supervises ordinary turns locally and leaves provider goals untouched. No other native hard budget is asserted. The [Symphony accounting notes](https://github.com/openai/symphony/blob/main/elixir/docs/token_accounting.md) explain the cumulative accounting problem.

[Antigravity CLI usage](https://antigravity.google/docs/cli/commands/usage/) is separate from ACP session context. See also [Claude user input](https://code.claude.com/docs/en/agent-sdk/user-input), [ACP elicitation](https://agentclientprotocol.com/protocol/v1/elicitation), [ACP prompt cancellation](https://agentclientprotocol.com/protocol/v1/prompt-turn), [Pi RPC commands](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc-commands.md), and [Tauri WebView drop events](https://v2.tauri.app/reference/javascript/api/namespacewebview/). [OpenAI Responses steering](https://developers.openai.com/api/docs/guides/steering) requires a different transport from Hub’s text API adapter. [Grok subscription information](https://docs.x.ai/x-subscription/pricing) alone does not establish a per-account quota API.

The comparisons included [Codex Monitor](https://github.com/manuelsh/codex-monitor), [QuotaMaestro](https://github.com/SeptYagu/codex-usage-overlay), [Codexometer](https://github.com/merefield/codexometer), [ccusage](https://github.com/ccusage/ccusage) and [Agent Trace](https://github.com/KiranRajeev-KV/agenttrace). The task list builds on the worker, provider readings and pricing already in Hub. No third-party code or artwork was imported for these features.
