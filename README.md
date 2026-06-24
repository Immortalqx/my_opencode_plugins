# my_opencode_plugins

Personal opencode plugin collection. Each plugin is a top-level directory; a valid plugin directory contains a TS file (entry) and a slash command markdown file (if applicable).

| Plugin | OpenCode | Control | Slash command | Description |
|---|---|---|---|---|
| [`force_loop`](force_loop/) | 1.17.x | Plugin drives everything | `/force_loop` | User-driven recurring message. Agent never sees the loop exists. |
| [`loop`](loop/) | 1.17.x | LLM drives start/stop | `/loop` | LLM-driven recurring message. Model calls `loop_start` / `loop_stop` tools. |

Both plugins implement fixed-interval message injection in the current session. They differ only in **who controls the loop lifecycle** (the plugin or the LLM).

Future plugins land alongside these with the same convention.

## Layout

```
my_opencode_plugins/
├── .gitignore
├── LICENSE                              # MIT
├── README.md                            # this file
├── CHANGELOG.md
├── force_loop/                          # plugin: opencode-force-loop (user-driven)
│   ├── force_loop.ts                    # plugin entry
│   └── force_loop.md                    # slash command definition (/force_loop)
└── loop/                                # plugin: opencode-loop (LLM-driven)
    ├── loop.ts                          # plugin entry
    └── loop.md                          # slash command definition (/loop)
```

## Install a plugin

opencode loads plugins from one of two scopes:

- **Project**: `<project>/.opencode/plugins/<name>.ts` and `<project>/.opencode/commands/<name>.md`
- **User (global)**: `~/.config/opencode/plugins/<name>.ts` and `~/.config/opencode/commands/<name>.md`

For each plugin, copy both files into the matching scope. Plugin and command file names share the plugin's identity (`loop.ts` + `loop.md` for `loop`, `force_loop.ts` + `force_loop.md` for `force_loop`):

```bash
# Project scope (example for loop)
mkdir -p .opencode/plugins .opencode/commands
cp loop/loop.ts       .opencode/plugins/loop.ts
cp loop/loop.md       .opencode/commands/loop.md
cp force_loop/force_loop.ts .opencode/plugins/force_loop.ts
cp force_loop/force_loop.md .opencode/commands/force_loop.md

# OR user (global) scope
mkdir -p ~/.config/opencode/plugins ~/.config/opencode/commands
cp loop/loop.ts       ~/.config/opencode/plugins/loop.ts
cp loop/loop.md       ~/.config/opencode/commands/loop.md
cp force_loop/force_loop.ts ~/.config/opencode/plugins/force_loop.ts
cp force_loop/force_loop.md ~/.config/opencode/commands/force_loop.md
```

Restart opencode (or it will hot-reload on next session start). Verify with:

```bash
# force_loop
grep '"service":"force_loop"' ~/.local/share/opencode/log/opencode.log | tail -3

# loop
grep '"service":"loop"' ~/.local/share/opencode/log/opencode.log | tail -5
```

To uninstall, delete the four files (two plugins) or the two files (one plugin) from the target scope.

## Which plugin should I use?

- **`force_loop`** — You want exact control. The loop runs whether the model wants it or not. The model sees only the message body, never `/force_loop`, and cannot stop or restart the loop. To stop, exit the session or wait for `--max` to run out. **Best for**: production work, autonomous overnight runs, exact timing guarantees, when you don't trust the model to behave.
- **`loop`** — You want the model in charge. The model sees your `/loop ...` command verbatim, decides when to call `loop_start` / `loop_stop`, and can stop early if it judges the task is done (or refuse to start if it doesn't understand). **Best for**: exploratory work, multi-stage plans, when you want the model to control pacing.

Both plugins share the same `Map<sessionID, Job>` in-memory state model and `waitForIdle` semantics. The difference is purely about **who** drives the lifecycle.

---

## Plugin: `force_loop` — user-driven recurring message

Plugin fully owns the loop. The agent never sees the `/force_loop` command text, never sees any tool, and cannot influence the loop. Use this when you want exact control.

### Usage

```bash
# Default: 3 total LLM calls (your submit + 2 loop fires), every 5s
/force_loop 5s "继续推进 plan.md"

# Explicit cap: 5 total LLM calls, every 2s
/force_loop 2s --max 5 "ping"

# Effectively no loop (only your submit, 0 loop fires)
/force_loop 5s --max 1 "once"
```

`<interval>` accepts `Ns`, `Nm`, or `Nh` (seconds, minutes, hours).

### What you see (toast sequence)

For `/force_loop 5s --max 3 "ping"`:

| When | Toast | Meaning |
|---|---|---|
| You submit | `/force_loop 3× every 5s` | Cap + interval acknowledged |
| 5s later | `/force_loop 1/2` | First loop fire complete |
| 10s later | `/force_loop 2/2` | Second loop fire complete |
| 15s later | `/force_loop stopped: ran 3×` | Cap reached, loop ended |

### How to stop a loop

- **Exit the current opencode session.** The `session.deleted` hook cleans up the timer and the in-memory `Map<sessionID, Job>`. The loop is gone.
- **Let `--max` run out.** The loop stops itself and toasts `/force_loop stopped: ran N×`.
- There is **no** `/force_loop stop` slash command. (See "Why no stop" below.)

### Why no stop / status

In opencode 1.17.8, any throw from a `command.execute.before` hook is caught by the server's HTTP error middleware ([`packages/opencode/src/server/routes/instance/httpapi/middleware/error.ts`](https://github.com/anomalyco/opencode/blob/v1.17.8/packages/opencode/src/server/routes/instance/httpapi/middleware/error.ts)) and logged at `level=ERROR`. That log line bleeds into the TUI terminal via the Bun-worker stderr path (same mechanism as [#20047](https://github.com/anomalyco/opencode/issues/20047)), polluting the chat area with a stack-trace block.

The upstream proposal to add a `cancelled` / `noReply` field to the hook output is still pending in [#9306](https://github.com/anomalyco/opencode/issues/9306), [#18554](https://github.com/anomalyco/opencode/issues/18554), and [#27520](https://github.com/anomalyco/opencode/issues/27520). Until those land, there is no clean way to short-circuit the runner from a hook.

`force_loop` accepts the trade-off: it doesn't need `/force_loop stop` because the loop is by definition user-driven. The user exits the session when done.

### How it works

`command.execute.before` runs before the runner resolves the slash template and calls `prompt()`. The hook does two things:

1. **Schedule a timer** for the next loop fire. First fire is at `intervalMs` (not at `t=0`); the slash command runner's own `prompt()` call IS the first LLM turn.
2. **Replace the parts** the runner will send. The slash template `force_loop.md` is empty, so the runner would otherwise send `[]` (empty user message). The hook mutates `output.parts` in place (same array reference): `output.parts.length = 0; output.parts.push({ type: "text", text: parsed.message })`. The LLM sees only the loop message, identical to what every subsequent fire will send.

After `intervalMs`, the timer triggers `fire()`, which:
1. Polls `client.session.status()` until the session reports `idle` (30s budget). This guarantees the LLM has finished the previous turn before we inject the next message.
2. Re-reads the last user message's `agent` so a mid-loop agent switch (`build` → `plan`) is honoured.
3. Calls `client.session.prompt({ path: { id }, body: { agent?, parts: [{ type: "text", text: job.message }] } })`.
4. Increments `job.iteration`, shows the progress toast, and arms the next timer.

All state is in-memory (`Map<sessionID, Job>`). No persistence: closing the TUI, an opencode crash, or a plugin reload kills any in-flight loop.

### Verification

```bash
/force_loop 10s "test"
# wait ~15s, observe toasts
# /force_loop 1/2 then /force_loop 2/2

/force_loop 5s --max 1 "once"
# immediate toast /force_loop 1× every 5s; then /force_loop stopped: ran 1×

grep '"service":"force_loop"' ~/.local/share/opencode/log/opencode.log | tail -10
# should see: "force_loop plugin loaded", "force_loop started", "fire ok", "force_loop maxTurns reached"
```

### Caveats

| ⚠️ | Avoid `<interval> = 5m` exactly | Some upstream providers cap prompt-cache TTL at 5 min. Use 4m or 6m+ to keep the loop on the warm side of the cache window. |
|---|---|---|
| ⚠️ | Avoid the literal string `--max` in the message | If your message contains `--max 50`, it'll be parsed as the cap flag and the rest of the message is treated as the loop body. Quote or rephrase. |
| ⚠️ | No persistence | Loop dies on TUI close, opencode crash, or plugin reload. By design — this is a session-scoped timer. |
| ⚠️ | Long-running agent turns | `waitForIdle` (30s budget) gives up and reschedules. If the agent consistently takes > 30s per turn, fires will coalesce and you'll see fewer toasts than expected. The loop itself stays correct (it just re-polls). |
| ⚠️ | First LLM call is your submit | The slash command runner's own `prompt()` IS iteration 0. The first toast you see is `/force_loop 1/M` after the first loop fire (not after your submit). |

---

## Plugin: `loop` — LLM-driven recurring message

The model is in charge. Your `/loop <interval> "msg"` is sent verbatim to the LLM, and the LLM decides whether and when to start and stop the loop by calling the `loop_start` and `loop_stop` tools. Use this when you want the model to control pacing.

### Usage

```bash
# Bare command — LLM sees "/loop 5s "ping"" verbatim and decides
/loop 5s "ping"

# With max cap
/loop 2s --max 5 "summary"
```

`<interval>` accepts `Ns`, `Nm`, or `Nh` (seconds, minutes, hours).

### What the LLM does

After receiving your `/loop ...` message, the LLM is expected to:

1. Call `loop_start(interval="<as typed>", message="<as typed>", maxTurns=<N or omit>)` to start the loop. The plugin sets the timer, and starts injecting `message` into the session every `intervalMs` starting from the next interval.
2. Process each injected message normally. After the model responds, the next fire is armed.
3. Call `loop_stop()` when the user explicitly tells it to stop, or when `--max N` is reached (the plugin handles the cap automatically; the model typically does not need to call `loop_stop` in that case).

### How to stop a loop

- **Tell the model to stop.** The LLM calls `loop_stop()`. This is the normal path.
- **Let `--max N` run out.** The plugin auto-stops and the session simply sees no more injected messages.
- **Exit the current opencode session.** The `session.deleted` hook cleans up.

### Why LLM-driven?

Sometimes the model knows better than you when to stop. If you're running a multi-stage plan (Stage A → B → C → D), the model can call `loop_stop` after Stage D and not before. If you use `force_loop`, the loop continues running until you manually exit — and the model may keep generating responses even after it's done.

The trade-off: the model can also `loop_stop` too early, or refuse to `loop_start` if it doesn't understand your command. The tool descriptions and the system reminder in `command.execute.before` are designed to make both behaviours reliable in practice, but they're not guarantees.

### How it works

`command.execute.before` (slash command hook) and `tool.{loop_start, loop_stop}` (LLM-callable tools) cooperate:

1. **User types `/loop 5s "ping"`** → slash command runner fires `command.execute.before`. The hook:
   - Validates the args via `parseLoopArgs`.
   - Mutates `output.parts` so the LLM sees the full verbatim `/loop 5s "ping"` text (instead of just `5s "ping"`, which is what the slash runner would otherwise produce from the empty template). This matches Claude Code's behaviour.
   - Appends a system reminder part instructing the LLM: "you MUST call the loop_start tool now to actually start the loop".
2. **Runner calls `prompt()`** with the mutated parts. The LLM processes the request and (in the well-behaved case) calls `loop_start(interval="5s", message="ping")`.
3. **`loop_start` tool execute** (in `tool.loop_start`):
   - Parses the interval string, sets up an in-memory `Job`, arms the first timer.
   - Returns a short status string ("loop started: fires every 5000ms, 3 total LLM calls. Call loop_stop when the user's task is complete to end the loop.") which the LLM sees as the tool result.
4. **After `intervalMs`**, `fire()` runs:
   - `waitForIdle` polls `client.session.status()` until the session reports `idle` (30s budget).
   - Re-reads the last user message's `agent` for mid-loop agent switches.
   - Calls `client.session.prompt({ parts: [{ type: "text", text: job.message }] })` — note the bare message text, not `/loop ...`. The LLM sees this as a regular user message.
5. **The LLM processes** the injected message and either responds normally, or (if it deems the loop done) calls `loop_stop()`. `loop_stop` removes the in-memory job and clears the timer.

Prefix-cache note: the only cache break in the loop's lifetime is at submit time (the `command.execute.before` hook mutates `output.parts` to include the system reminder). Subsequent fires inject the bare `job.message` string, identical across iterations, so prompt caching is preserved across the loop's lifetime.

### Tool reference

#### `loop_start(interval, message, maxTurns?)`

- `interval` (string, required) — interval between loop fires. Human-friendly form (`5s`, `10m`, `2h`) or raw ms (`5000`).
- `message` (string, required) — message to inject on every loop fire. Strip the surrounding quotes from `/loop 5m "msg"` — the inner string is the value.
- `maxTurns` (number, optional) — total LLM-call cap the user asked for (`--max N`). Omit or 0 for unbounded. The plugin handles the `-1` conversion to internal fire count.

#### `loop_stop()`

- No arguments. Idempotent: returns `'no loop running'` if no loop is active.

### Verification

```bash
/loop 5s "ping"
# 5s later, observe chat: user message "ping" injected
# 5s later, observe chat: user message "ping" injected again
# at this point, model is still responding to each "ping". Tell it "够了" or "stop"
# observe tool call: loop_stop, then the model says "loop stopped"

grep '"service":"loop"' ~/.local/share/opencode/log/opencode.log | tail -10
# should see: "loop plugin loaded (LLM-driven)", "loop started", "loop stopped by LLM"
```

### Caveats

| ⚠️ | LLM may not call `loop_start` | The system reminder in `command.execute.before` and the `loop_start` description strongly encourage it, but the model is free to ignore them. If this happens, rephrase your message: "请调用 loop_start tool 启动 5m 间隔的 loop, message 是 ping" |
|---|---|---|
| ⚠️ | LLM may call `loop_stop` too early | The `loop_stop` description explicitly forbids stopping on partial-task completion, but the model can still call it. If this happens, just re-issue `/loop ...` — `loop_start` replaces the running job. |
| ⚠️ | Avoid `<interval> = 5m` exactly | Same cache caveat as `force_loop`. Use 4m or 6m+. |
| ⚠️ | No persistence | Loop dies on TUI close, opencode crash, or plugin reload. |
| ⚠️ | Long-running agent turns | `waitForIdle` (30s budget) gives up and reschedules. Same semantics as `force_loop`. |
| ⚠️ | Plan mode | In `plan` mode, slash commands are read-only: the LLM can describe the plan but cannot call `loop_start` (plan mode blocks tool calls). Switch to `build` mode to actually start the loop. |

---

## Authoring a new plugin

1. `mkdir <plugin-name>/`
2. Add `<plugin-name>/<entry>.ts` implementing the hooks you need from `@opencode-ai/plugin`.
3. (Optional) Add `<plugin-name>/<command>.md` if your plugin registers a slash command. The slash command's name is the file name minus `.md`.
4. Add a top-level section in this README under "Plugins" describing what it does, usage, and caveats.
5. Add a `[<plugin-name>]` version block in `CHANGELOG.md`.
6. Open a PR.

## Compatibility

- opencode **1.17.x**
- Plugin SDK: `@opencode-ai/plugin@1.17.8`
- Runtime: Bun (opencode bundles Bun; no extra install needed)
- 0 npm dependencies, 0 test framework, 0 build step. TypeScript runs directly.

## License

MIT — see [`LICENSE`](LICENSE).
