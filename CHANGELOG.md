# Changelog

## 0.10.15 — 2027-01-02

- Added provider installation through WinGet, workspace access defaults and custom permission controls. Improved Grok discovery and sign-in isolation.

- Added task budgets, account reserves, a managed task list and local PNG receipt previews in Agents. Enforcement depends on the timing and scope of provider reports.
- Added warnings for budget consumption and repeated tool failures. A disconnected task retains its last observations.
- Scoped composer permission choices, added file and folder references and inline provider questions, and separated live steer, queue and interrupt-and-send.
- Updated quota freshness checks and Codex cumulative usage accounting. See the [provider matrix](docs/AGENT-BUDGETS.md) for coverage and known limitations.
