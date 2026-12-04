# Astra Staff Audit Summary & Remediation Log

Independent staff-level security, performance, and robustness audit performed by `gpt-6.2-astra` (`high`). All 18 findings were triaged and addressed in the bridge and PWA:

| # | Severity | Finding | Remediation Implemented |
| --- | --- | --- | --- |
| 1 | Critical | Open-by-default API; missing Host/Origin/Content-Type checks | Real mode fails closed unless `BRIDGE_TOKEN` (or explicit `ALLOW_INSECURE_OPEN=1`) is set. Added Host allowlist, Origin/`Sec-Fetch-Site` validation on all mutations (including login/logout), and strict `application/json` enforcement on body-bearing writes. |
| 2 | Critical | `ALLOW_TAILSCALE_HEADER` unused; header-only auth spoofable | Enforced `ALLOW_TAILSCALE_HEADER` + loopback peer check (`127.0.0.1`/`::1`). Rejected non-loopback header-only configs at startup. |
| 3 | High | Failed `cmux events` spawn doubles retries; undrained stderr | Single generation-tracked exit handler (at most one retry per child), bounded stderr draining, and clean child reaping on shutdown. |
| 4 | High | Unbounded SSE backpressure, connections, and child concurrency | Added global/per-session SSE caps, backpressure-aware latest-only coalescing with byte/time budget, filtered event frames, and bounded concurrency semaphore (`pLimit`). |
| 5 | High | `cmux 0.65.2` `sidebar-state` emits text `key=value`, not JSON | Added dedicated `parseSidebarStateText()` matching `cmux 0.65.2`'s exact output (`cwd`, `focused_cwd`, `git_branch`, `pr`, `ports`, `progress`, `status_count`, `log_count`) with JSON fallback and `unknown` state when unavailable. |
| 6 | High | Late screen/diff response can show Surface A while approving Surface B | Added monotonic `selectionGen` + canonical surface check; late responses are discarded; quick-keys & send are locked until the selected surface's screen is confirmed live (and lock if the surface closes). |
| 7 | High | Password passed in CLI `argv`; raw stdout/args leaked in errors | Removed `--password` from `argv` (env-only with minimal child env); sanitized and bounded all error diagnostics. |
| 8 | High | Paste `EPIPE` crash, unbounded stdio, timeout race, unordered input | Handled `stdin` errors, capped stdio bytes, awaited child exit with `SIGKILL` escalation, serialized mutations per surface, surfaced `outcomeUnknown` on ambiguous timeout, and guarded composer drafts. |
| 9 | Medium | High steady-state spawn rate (`5 + N` per poll) | Cached `version`/`socket-status` (60s), dropped redundant `ping` on healthy `tree`, capped sidebar concurrency, added minimum refresh cadence + adaptive idle screen backoff, and stopped screen polling off the Terminal tab. |
| 10 | Medium | Unchanged state retransmitted every poll due to `timestamp` | Added content `revision` hash excluding `timestamp`, single-serialized SSE frames, and visibility-aware DOM rendering. |
| 11 | Medium | SSE commits `200` before initial state; initial/periodic screen race | Fetch initial state before committing `200` headers; single-flight screen reads with monotonic revision and trailing dirty poll after mutations. |
| 12 | Medium | Silent parser failures; split multibyte UTF-8 in event stream | Used `StringDecoder('utf8')` + bounded line buffer, explicit `stale`/error propagation, and distinct `missing_socket` / `cmux_only` / `bad_password` diagnostics. |
| 13 | Medium | iOS resume/auth expiry/allowlist denial race | Checked `ALLOWED_TAILSCALE_USERS` during login (`403`), single visibility-aware SSE connection owner closing on `hidden`/`pagehide`, and auth probe on stream failure. |
| 14 | Medium | Cookie holds raw reusable `BRIDGE_TOKEN`; unthrottled login | Exchanged token for revocable in-memory session IDs with TTL, logout revokes sessions + active SSE streams, added per-peer login rate limiting and trusted `COOKIE_SECURE` handling. |
| 15 | Medium | Git helpers can execute; `maxBuffer`/timeout reported as clean tree | Disabled external diff/textconv/fsmonitor with minimal env, streamed bounded diff bytes, and distinguished `clean`, `untracked_only`, `dirty`, `truncated`, and `error`. |
| 16 | Medium | Shutdown lacks deadline and leaks untracked children | Started HTTP listener before timers/event child, tracked all spawned children for cancellation, and added bounded graceful shutdown + `closeAllConnections()`. |
| 17 | Low | Static file handler follows symlinks | Restricted static serving to an explicit 6-file allowlist with `realpath` containment verification. |
| 18 | Low | SW cache ownership & mock storage unbounded | Scoped SW cache cleanup to `cmux-remote-*` and exact shell paths using `event.waitUntil`; bounded mock screen history (lines + bytes), rejected unknown mock surfaces, and honored `lines`. |

## Post-Fix Verification Pass (`gpt-6.2-astra`)

A follow-up independent verification audit caught and resolved 12 additional edge cases before sign-off:
- Returned fixture diffs in `MOCK_MODE` instead of running `git` against real host directories.
- Refused `git status`/`diff` on repos with executable `filter.*.clean` / `filter.*.process` hooks and treated timed-out repo probes as explicit `error` states.
- Reserved SSE capacity *before* awaiting initial state, revalidated session liveness before committing `200`, and wired `SessionStore` eviction/expiry callbacks to drop active SSE streams.
- Added a bridge-wide `ConcurrencyLimiter` (`src/limiter.ts`, max 8 concurrent child processes) shared by both `cmux` and `git` runners.
- Cleared terminal arming (`screenConfirmedFor`) on `screen_error` / SSE disconnect, propagated monotonic `screen.rev` to discard delayed manual refreshes, and retained remaining pending SSE frames across repeated backpressure.
- Preserved last-known notifications on transient `list-notifications` failures (marking state stale), marked `newWorkspace`/`closeSurface` as mutations (`504 outcomeUnknown` on timeout), enforced exact `application/json` media type matching, and checked `res.ok` before locking UI on logout.
