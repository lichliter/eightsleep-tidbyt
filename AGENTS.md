# Contributor notes

Use Node.js 22.9 or newer. Run `npm ci` and `npm test`. Use `npm run preview-mock -- split-diff` to inspect both temperature extremes at 10× scale.

- Keep read-only Pod requests and normalization in `src/sources/`, layout selection in `src/display/resolver.mjs`, and pixels in `src/display/frame.mjs`.
- Preserve signed levels, independent physical sides and the distinction between the requested level and current device level. Unknown or unavailable readings must never cause a spurious standby deletion.
- Keep account and display credentials in the ignored `.env`. Probe and log output must remain safe to share. Use synthetic fixtures for tests.
- Keep API origins fixed for Eight Sleep, validate the Tidbyt destination before sending its bearer, refuse redirects, bound response bodies and propagate cancellation.
- Test retry and ordering across push, standby deletion and a subsequent wake. Check split and unified output at the maximum value widths.

## Multi-Agent Workflow (Gemini 4 Neon Orchestrator → GPT-6.3 Astra Worker & Reviewer)

Use this workflow for non-trivial changes in this repository:

- **Orchestrator:** **Gemini 4 Neon via Antigravity** (`antigravity` / `gemini-4-neon`, top-level thread) — scope the task, inspect code/state, write clear briefs, coordinate worker & review passes, fix small/surgical findings directly, run final verification (`npm test`, `npm run preview-mock -- split-diff`), commit, and report to the user.
- **Implementation Worker:** **GPT-6.3 Astra via Codex** (`delegate_task` with `role: "implementation"`, `target: { providerInstanceId: "codex", model: "gpt-6.3-astra" }`) — implement substantive features, refactors, bug fixes, tests, and multi-item review remediation.
- **Reviewer:** **GPT-6.3 Astra via Codex** (`delegate_task` with `role: "review"`, `target: { providerInstanceId: "codex", model: "gpt-6.3-astra", options: { reasoningEffort: "high" } }`) — run an independent review in a fresh delegate before finishing, and launch a new `delegate_task` for any re-check.
- Call `orchestrator_capabilities` once per thread before the first `delegate_task`. Delegated children do their own work without spawning nested delegates.
