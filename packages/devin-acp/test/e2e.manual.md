# devin-acp end-to-end verification (real machine)

- Date: 2026-12-02/03 (machine clock 2026-12-03 UTC)
- devin: devin 3000.16.11 (75828d707425)
- magpie: 0.1.5445
- Code: 4afb64f (main: three-reviewer fix wave e974f9d..4afb64f)
- Model: `swe-2-1-medium` (first non-adaptive/fusion id of 121 from `hooks.provider.models`)
- Script: `test/e2e.manual.mjs` (`bun test/e2e.manual.mjs`; `ONLY="a,b"` selects checks). Fresh temp state dir under /tmp/opencode per run.
- Final run (post three-reviewer fixes): /tmp/opencode/e2e-reviewfix.log, exit 0: 7 PASS, 1 NOT EXERCISED, 0 FAIL.
- Prior run (post whole-branch fix wave): /tmp/opencode/e2e-postfix.log, exit 0: 7 PASS, 1 NOT EXERCISED, 0 FAIL.

## Checks (run8, final code 4afb64f)
| Check | Result | Assertions and evidence |
|---|---|---|
| streaming | PASS | status 200; first text_delta 4470ms, message_stop 7022ms, gap 2552ms (>=300ms); 102 text_delta events (>=3 required). |
| bridge tool | PASS | stop1=tool_use; id `3093a65a-4356-47d3-9715-e3c65fef11da` is in the active turn's pending set; parkedCount=1; tool_result then end_turn "done"; same sessionId (`crocus-pendulum`) and pid 128974. |
| identical-args parallel tools | **NOT EXERCISED** | 3 attempts; batch counts [0,0,0] (the model issued no bridged tool_use in the turn). Collision handling is covered by unit test test/bridge.test.ts "routes identical-argument parallel calls". |
| parked continuation survives 90s | PASS | stop1=tool_use; parkedCount=1 right after park and still 1 after 90s; pid 131951 unchanged, sessionId `like-town` unchanged; then end_turn "done" (resumed, not rebuilt). |
| abort | PASS | aborted at 2001ms, stream ended 2001ms (0ms after abort), no hang; follow-up took the new_turn path on the same session: sessionId `skillful-echium` and pid 134022 unchanged; end_turn "OK". |
| 401 | PASS | status 401, X-Magpie-Sign-In: expired. |
| restart recovery | PASS | kill -9 pid 134328; first request after the kill: 200, end_turn, "PINEAPPLE", new pid 134789. |
| no orphans | PASS | forced single evict: pid 135174 gone, its cwd removed; then pool.shutdown(): all 10 tracked pids dead, no session cwd left. |

## Checks (run7, code 000656e)
| Check | Result | Assertions and evidence |
|---|---|---|
| streaming | PASS | status 200; first text_delta 18045ms, message_stop 47444ms, gap 29399ms (>=300ms); 103 text_delta events (>=3 required); 111 SSE events. |
| bridge tool | PASS | stop1=tool_use; id `69d733db-6c89-4b5a-81ed-ad22ef739661` is in the active turn's pending set; parkedCount=1; tool_result then end_turn "done"; same sessionId (`petal-musician`) and pid 809793. |
| identical-args parallel tools | **NOT EXERCISED** | 3 attempts; batch counts [0,0,0] (the model issued no bridged tool_use in the turn). Collision handling is covered by unit test test/bridge.test.ts "routes identical-argument parallel calls". |
| parked continuation survives 90s | PASS | stop1=tool_use; parkedCount=1 right after park and still 1 after 90s; pid 814312 unchanged, sessionId `abyssinian-mangosteen` unchanged, aliveAfter90s=true; then end_turn "done" (resumed, not rebuilt). |
| abort | PASS | aborted at 2001ms, stream ended 2002ms (1ms after abort), no hang; follow-up took the new_turn path on the same session: sessionId `accurate-catamaran` and pid 817208 unchanged; end_turn "OK". |
| 401 | PASS | status 401, X-Magpie-Sign-In: expired. |
| restart recovery | PASS | kill -9 pid 817543; first request after the kill: 200, end_turn, "PINEAPPLE", new pid 817894. |
| no orphans | PASS | forced single evict: pid 818135 gone, its cwd removed; then pool.shutdown(): all 10 tracked pids dead, no session cwd left. |

## Checks (run6, code 7e87f0c)

## Install into magpie
- `magpie plugin add ./packages/devin-acp`: id `devin-acp`, 121 models, "not signed in".
- `magpie plugin login devin-acp` completes non-interactively: "signed in to Devin (ACP)", list shows the account email. `logout` returns it to "not signed in". Plugin removed afterwards with `magpie plugin rm devin-acp`.

## Checks (run6)
| Check | Result | Assertions and evidence |
|---|---|---|
| streaming | PASS | status 200; first text_delta 9177ms, message_stop 12850ms, gap 3673ms (>=300ms); 104 text_delta events (>=3 required). |
| bridge tool | PASS | stop=tool_use; id is UUID `41efd9bb-d4e2-42c3-b172-753187b1b3fe` and is in the active turn's pending set; parkedCount=1; tool_result then end_turn "done"; same sessionId (`pollen-boursin`) and pid 666654. |
| identical-args parallel tools | **NOT EXERCISED** | 3 attempts with a prompt demanding two identical-arg calls in one step; batch counts [0,0,0] (the model issued no bridged tool_use in the turn). The real-machine parallel path was NOT exercised. Collision handling is covered only by unit test test/bridge.test.ts "routes identical-argument parallel calls". Earlier runs where the model made one call per step (batch count 1) are not parallel evidence and are not counted. |
| parked continuation survives 90s | PASS | stop1=tool_use; parkedCount=1 right after park and still 1 after 90s; pid 668794 unchanged, sessionId `unique-salsa` unchanged, alive after 90s; then end_turn "done" (resumed, not rebuilt). |
| abort | PASS | aborted at 2001ms, stream ended 1ms after abort; follow-up built from the real history [u1, a1, u3] (partial text was 0 chars, so history is consistent with the recorded hash) went the new_turn path on the same session: sessionId `granite-moonflower` and pid 673978 unchanged; end_turn "OK". No parking assertion (request has no tools). |
| 401 | PASS | status 401, X-Magpie-Sign-In: expired (wrapper CLI printing "Not logged in"). |
| restart recovery | PASS | kill -9 pid 674299; first request after the kill: 200, end_turn, "PINEAPPLE", new pid 674589. |
| no orphans | PASS | forced single evict: pid 677190 gone, its cwd removed, session removed; then pool.shutdown(): all 10 tracked pids dead, no session cwd left. (No cmdline/pgrep filter: devin's argv does not contain the state dir.) |

## Notes
- run8 re-ran the same 8 checks on the three-reviewer fix wave (resume requires a parked turn, trailing tool-result run, duplicate no-op, teardown clears timers/pending/unparks, group-kill on failed startup, `metadata.session_id`, shared `isToolResultOnly`, `forgetUsage` on evict/shutdown, URL image fetch→base64, model ordering/`free`, usage degrade). 197 unit tests pass; no regression.
- run7 re-ran the same 8 checks after the whole-branch fix wave (C1 cancelled-body recovery, system prompt, raw per-call usage, post-park tool delivery, cancel-before-next, sync group kill + ws sweep, env-token bridge, sandbox api_error, busy-session eviction, cancelled-first-turn history, shared pool) and the batch-resume fix (000656e). No regression; restart recovery still passes on the first request after the kill.
- Before the eviction fix (run3), restart recovery failed on the first request after the kill; fixed by 5f07b5c, passing since run4.
- run4 streaming gap was 278ms on a 100-number prompt (model speed); prompt lengthened to 300 numbers, 300ms threshold unchanged.
- abort partialChars is 0 here: the model emits no text within 2s. The follow-up therefore uses the history with an empty assistant text, which still matches the session's recorded hash; that path (new_turn, same pid and session) is what was asserted.
