# Progress

## Current State

- commit: 14ddd4a (working tree: 0.8.1 P0–P4)
- tests: 309 pass / 0 fail / 9 skipped (318 total)
- in progress: final review of the 0.8.1 diff
- next: review diff; commit only when the user asks
- blockers: none

## In Progress

P0–P4 are implemented, covered by tests and verified with `make check`. The
repository-level harness artifacts load through `createFileHarnessStore()` and
render into a session prompt.

## Next Steps

- Review the full `git diff` (no commit/push without an explicit request).
- Keep `make check` at 0 failures while touching `src/providers/`.
- Extend `tests/harness-context.test.js` if a new harness field is added.

## Blockers

None.
