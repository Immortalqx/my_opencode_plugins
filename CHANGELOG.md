# Changelog

All notable changes to plugins in this repository are documented here. Each plugin keeps its own version line; this file groups them by plugin and by repository-wide release epoch.

Format: `[plugin] version — short summary`. Newest first per plugin.

---

## loop (opencode-loop) — LLM-driven recurring message

### v0.8 — 2026-06-24
- **Added** `loop_start` and `loop_stop` tools. The LLM autonomously manages the loop lifecycle. User types `/loop <interval> "<msg>"`, the slash command runner sends the text verbatim to the LLM, and the LLM calls `loop_start` / `loop_stop` to control the loop.
- **Added** `command.execute.before` hook. Detects `/loop` slash command, validates args via `parseLoopArgs`, mutates `output.parts` so the LLM sees the full `/loop 5s "msg"` text (instead of just `5s "msg"`), and appends a system-reminder part instructing the LLM to call `loop_start`. This compensates for the LLM occasionally treating the slash command as a literal message and responding once instead of starting the loop.
- **Tool descriptions** are tuned for LLM behaviour: `loop_start` description uses "MANDATORY" to push the LLM to call it; `loop_stop` description explicitly forbids stopping on partial-task completion (e.g. after Stage A in a 4-stage plan).
- **Cache behaviour**: only one cache break per loop (at submit time, when the hook mutates `output.parts`). Subsequent fires inject the bare `job.message` text, identical across iterations, so prompt caching is preserved across the loop's lifetime.
- **Plan mode**: in `plan` mode, slash commands are read-only — the LLM can describe the plan but cannot call `loop_start`. Switch to `build` mode to actually start the loop.
- File `loop.ts` ≈ 320 lines, no deps, no tests. 2 tools + 2 hooks.

---

## force_loop (opencode-force-loop) — user-driven recurring message

### v0.7 — 2026-06-15 (renamed from `loop` v0.7)
- **Renamed** plugin `loop` → `force_loop`. The slash command is now `/force_loop <interval> "<msg>"`. This distinguishes it from the new LLM-driven `loop` plugin in this repo.
- **Rationale**: there are now two looping plugins — `force_loop` (plugin owns everything, agent unaware) and `loop` (LLM owns the lifecycle). The old `loop` behaviour is the plugin-driven one, which we now call `force_loop`.
- **No code changes** beyond string renames. The behaviour is identical to `loop` v0.7:
  - `command.execute.before` hook validates args, mutates `output.parts` to bare `parsed.message` (so the LLM never sees `/force_loop ...`), and arms a timer.
  - First LLM call is the slash command runner's own `prompt()`; subsequent calls are timer-driven `client.session.prompt({ parts: [{ type: "text", text: job.message }] })` after `waitForIdle`.
  - `session.deleted` hook cleans up the timer and in-memory `Map<sessionID, Job>` on session exit.
  - `--max N` defaults to 3 (counting the user's submit + N-1 loop fires).
  - Per-fire toast: `/force_loop N/M`; cap toast: `/force_loop stopped: ran N×`.
- **No tools exposed to the LLM.** The plugin is fully user-driven; the LLM has no way to start, stop, or even know about the loop. To stop, the user exits the session.
- File `force_loop.ts` ≈ 295 lines, no deps, no tests. 0 tools + 2 hooks.

### v0.6 — 2026-06-19 (under old name `loop`)
- **Added** `output.parts.length = 0` mutation in the hook. The slash command runner holds a reference to the same `output.parts` array, so clearing it in place and pushing a new `{ type: "text", text: parsed.message }` makes the LLM see only the loop message.
- **Added** `job.iteration === 0` skip in `fire()`'s `waitForIdle` path. Otherwise the first fire deadlocks waiting for the slash command's own prompt to complete.

### v0.5 — 2026-06-19 (under old name `loop`)
- **Fixed** `loop.md` body left empty. Previously a non-empty template would have the runner interpolate the args and inject them into the prompt, leaking `/loop 5s ping`-style content to the LLM.

### v0.4 — 2026-06-18 (under old name `loop`)
- **Changed** SDK API names to match the real v2 client surface (`client.app.log`, `client.tui.showToast`, `client.session.prompt`, `client.session.status`, `client.session.messages`).
- **Changed** `RequestResult` unpacking: every call site now reads `r.data` and `r.error` explicitly.
- **Changed** all error paths log to `client.app.log` so failures are visible in `~/.local/share/opencode/log/opencode.log`.

### v0.3 — 2026-06-17 (under old name `loop`)
- **Added** race-safe `jobs.delete()` before installing a new job for the same session.
- **Added** `waitForIdle(sessionId, maxMs=30s)` polling helper. Each fire waits for the session to become `idle` before injecting the next loop message.
- **Added** agent-aware fire: each fire re-reads the last user message's `agent` so a `/loop` started in `build` mode survives a switch to `plan` mode mid-loop.

### v0.2 — 2026-06-16 (under old name `loop`)
- **Removed** `noReply: true` from `client.session.prompt()` in `fire()`. The first version was a no-op silent injection; the user wanted each fire to trigger a real agent turn.

### v0.1 — 2026-06-15 (under old name `loop`)
- **Added** initial `/loop` plugin: 131 lines of TypeScript, 0 runtime dependencies, no persistence. Used `command.executed` hook (later renamed to `command.execute.before` in v0.1 fix).
