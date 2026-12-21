# Contributor notes

Use Node.js 22.9 or newer. Run `npm ci` and `npm test`. Use `npm run preview-mock -- split-diff` to inspect both temperature extremes at 10× scale.

- Keep read-only Pod requests and normalization in `src/sources/`, layout selection in `src/display/resolver.mjs`, and pixels in `src/display/frame.mjs`.
- Preserve signed levels, independent physical sides and the distinction between the requested level and current device level. Unknown or unavailable readings must never cause a spurious standby deletion.
- Keep account and display credentials in the ignored `.env`. Probe and log output must remain safe to share. Use synthetic fixtures for tests.
- Keep API origins fixed for Eight Sleep, validate the Tidbyt destination before sending its bearer, refuse redirects, bound response bodies and propagate cancellation.
- Test retry and ordering across push, standby deletion and a subsequent wake. Check split and unified output at the maximum value widths.
- When a change is finished, `npm test` passes and you have checked `npm run preview-mock -- split-diff`, commit it.
