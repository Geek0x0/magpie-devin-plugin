# devin-acp end-to-end verification (real machine)

- Date: 2026-12-02 (machine clock 2026-12-03 UTC)
- devin: devin 3000.16.11 (75828d707425)
- magpie: 0.1.5445
- Code: 5f07b5c (includes "evict dead sessions on acquire")
- Model: `swe-2-1-medium` (first non-adaptive/fusion id of 121 from `hooks.provider.models`)
- Script: `test/e2e.manual.mjs` (`bun test/e2e.manual.mjs`; `ONLY="a,b"` selects checks). State dir: fresh temp dir under /tmp/opencode per run.
- Final run: /tmp/opencode/e2e-run5.log, exit 0, 8/8 PASS.

## Install into magpie
- `magpie plugin add ./packages/devin-acp`: id `devin-acp`, 121 models, "not signed in".
- `magpie plugin login devin-acp` completes non-interactively: "signed in to Devin (ACP)", list shows the account email. `logout` returns it to "not signed in". Plugin removed afterwards with `magpie plugin rm devin-acp`.

## Checks (run5)
| Check | Result | Evidence |
|---|---|---|
| streaming | PASS | first text_delta 5817ms, message_stop 8197ms, gap 2380ms (>=300ms required). |
| bridge tool | PASS | tool_use id is UUID `4000d8a6-fb40-4bf0-bf1e-0db221659076`, parked=1; tool_result resumed to end_turn "done", same sessionId (`bubbly-force`) and same pid 643593. |
| identical-args parallel tools | PASS | distinct ids `d3e8e003-...` / `22fc6e18-...`; results "one"/"two" reached own calls, final text "one, two". |
| parked continuation survives 90s | PASS | parkedBefore=1, pid 644893 alive after 90s, then end_turn "done". |
| abort | PASS | aborted at 2001ms, stream ended 2002ms, parkedCount 0, follow-up end_turn "OK". |
| 401 | PASS | status 401, X-Magpie-Sign-In: expired (wrapper CLI printing "Not logged in"). |
| restart recovery | PASS | kill -9 pid 647735; first request after the kill: 200, end_turn, "PINEAPPLE", new pid 648055. |
| no orphans | PASS | all 8 tracked pids dead after pool.shutdown(); no pgrep/cwd match under the state dir. |

## Notes
- Before the fix (run3) restart recovery failed: the first request after the kill returned `error: ACP child exited (SIGKILL)`; only the resend recovered. Fixed by 5f07b5c.
- run4 (/tmp/opencode/e2e-run4.log) was 7/8: streaming gap was 278ms with the 100-number prompt (model speed, threshold unchanged at 300ms). The prompt was lengthened to 300 numbers; threshold not changed.
- identical-args parallel tools depends on the model choosing two calls in one step; it failed in 2 of 4 early runs on model behaviour and passed in the last 3 after the prompt was tightened.
- abort check shows partialChars=0 in some runs because the model emits no text within 2s; the abort/parked/follow-up assertions are unaffected (run4 had 162 chars).
