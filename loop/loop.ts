import type { Plugin } from "@opencode-ai/plugin"
import { tool } from "@opencode-ai/plugin/tool"

type Job = {
  intervalMs: number
  message: string
  maxTurns: number | null
  iteration: number
  timer: ReturnType<typeof setTimeout> | null
}

const jobs = new Map<string, Job>()

const LoopPlugin: Plugin = async ({ client }) => {
  const log = async (level: "info" | "warn" | "error", message: string, extra?: Record<string, unknown>) => {
    try {
      await client.app.log({
        body: { service: "loop", level, message, ...(extra ? { extra } : {}) },
      })
    } catch (e) {
      console.error("[loop] app.log failed:", e instanceof Error ? e.message : e)
    }
  }

  // Accepts both human-friendly ("5s", "10m", "1h") and raw ms ("5000").
  // LLM calls loop_start with the interval string exactly as the user typed
  // it; the plugin resolves to milliseconds here.
  const parseInterval = (s: string): number => {
    const m = /^(\d+)(s|m|h)?$/.exec(s.trim())
    if (m) {
      const n = parseInt(m[1], 10)
      const units: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000 }
      return n * (units[m[2] ?? "m"] ?? 60_000)
    }
    const raw = parseInt(s.trim(), 10)
    if (!isNaN(raw) && raw > 0) return raw
    throw new Error(`invalid interval: "${s}" (use 5s / 1m / 2h or raw ms)`)
  }

  // Parse `<interval> [--max N] "<message>"` from the slash-command argument
  // string. Used only by command.execute.before to validate the user's input
  // and produce a hint; the actual loop control is driven by the LLM calling
  // the loop_start tool. maxTurns is the user-facing total (their submit +
  // loop fires); the loop_start tool handles the -1 conversion to internal
  // fire count.
  const parseLoopArgs = (
    args: string,
  ): { interval: string; message: string; userMax: number | null } => {
    const tokens = args.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) throw new Error('usage: /loop <interval> [--max N] "<message>"')
    const interval = tokens[0]
    if (!/^(\d+)(s|m|h)?$/.test(interval) && isNaN(parseInt(interval, 10))) {
      throw new Error(`invalid interval: "${interval}" (use 5s / 1m / 2h or raw ms)`)
    }
    const rest = tokens.slice(1)
    let userMax: number | null = null
    const maxIdx = rest.indexOf("--max")
    if (maxIdx >= 0) {
      if (!rest[maxIdx + 1]) throw new Error("--max requires a number argument")
      const n = parseInt(rest[maxIdx + 1], 10)
      if (isNaN(n) || n < 1) throw new Error(`invalid --max: ${rest[maxIdx + 1]}`)
      userMax = n
      rest.splice(maxIdx, 2)
    }
    const message = rest.join(" ").replace(/^["']|["']$/g, "").trim()
    if (!message) throw new Error('message is required (use /loop 20m "msg")')
    return { interval, message, userMax }
  }

  const getStatus = async (sessionId: string): Promise<"idle" | "busy" | "retry" | "unknown"> => {
    try {
      const r = await client.session.status()
      if (r.error) {
        await log("warn", "session.status returned error", { err: JSON.stringify(r.error) })
        return "unknown"
      }
      const t = r.data?.[sessionId]?.type
      if (t === "idle" || t === "busy" || t === "retry") return t
      return "unknown"
    } catch (e) {
      await log("warn", "session.status threw", { err: e instanceof Error ? e.message : String(e) })
      return "unknown"
    }
  }

  const getAgent = async (sessionId: string): Promise<string | undefined> => {
    try {
      const r = await client.session.messages({ path: { id: sessionId } })
      if (r.error) return undefined
      const list = r.data ?? []
      const userMsgs = list.filter((m) => (m.info as { role?: string }).role === "user")
      const last = userMsgs[userMsgs.length - 1]
      return (last?.info as { agent?: string } | undefined)?.agent
    } catch {
      return undefined
    }
  }

  await log("info", "loop plugin loaded (LLM-driven)", { ts: Date.now() })

  const waitForIdle = async (sessionId: string, maxMs = 30_000): Promise<"ok" | "timeout" | "stopped" | "unknown"> => {
    const start = Date.now()
    let attempt = 0
    while (Date.now() - start < maxMs) {
      if (!jobs.has(sessionId)) return "stopped"
      attempt++
      const status = await getStatus(sessionId)
      if (status === "idle") return "ok"
      if (status === "unknown") return "unknown"
      await new Promise((r) => setTimeout(r, 500))
    }
    return "timeout"
  }

  const arm = (sessionId: string, job: Job, delayMs: number) => {
    if (job.timer) clearTimeout(job.timer)
    job.timer = setTimeout(() => {
      void fire(sessionId, job)
    }, delayMs)
  }

  const fire = async (sessionId: string, job: Job) => {
    if (!jobs.has(sessionId)) return

    if (job.maxTurns !== null && job.iteration >= job.maxTurns) {
      jobs.delete(sessionId)
      // Cap reached: silently stop. No final "loop ended" message is injected
      // because (a) the LLM already saw the last fire and can infer the cap was
      // hit from session history, and (b) every extra prompt costs tokens and
      // breaks the cache once. The LLM that wants to know can call loop_start
      // with the same params to inspect state, or just observe that no more
      // fires are arriving.
      await log("info", "loop maxTurns reached (silent stop)", { sessionId, iteration: job.iteration })
      return
    }

    const idleResult = await waitForIdle(sessionId)
    if (!jobs.has(sessionId)) return
    if (idleResult === "timeout") {
      await log("warn", "fire: waitForIdle timeout, rescheduling", { sessionId })
      arm(sessionId, job, job.intervalMs)
      return
    }

    const agent = await getAgent(sessionId)
    try {
      await client.session.prompt({
        path: { id: sessionId },
        body: {
          ...(agent ? { agent } : {}),
          parts: [{ type: "text", text: job.message }],
        },
      })
    } catch (e) {
      await log("warn", "fire prompt threw", { err: e instanceof Error ? e.message : String(e) })
    }

    if (!jobs.has(sessionId)) return
    job.iteration++
    arm(sessionId, job, job.intervalMs)
  }

  return {
    tool: {
      loop_start: tool({
        description:
          "Start a recurring message loop in the current session. " +
          "MANDATORY: when the user's message begins with `/loop <interval> \"<message>\"` " +
          "(optionally `--max N`), you MUST call this tool. The `/loop` text in the " +
          "user's message is the user's explicit request — do not just respond to the " +
          "message and skip the loop. If a loop is already running in this session, " +
          "it is replaced by the new one (call loop_stop first if you want to keep " +
          "the old one running, but normally replace is what the user wants). " +
          "After starting, the plugin will inject `<message>` into the session every " +
          "<interval>. Loop control belongs to the user, not to you — do NOT call " +
          "loop_stop on your own initiative.",
        args: {
          interval: tool.schema
            .string()
            .describe(
              "Interval between loop fires. Accepts human-friendly form (`5s`, `10m`, " +
                "`2h`) or raw milliseconds (`5000`).",
            ),
          message: tool.schema
            .string()
            .describe(
              "The message to inject on every loop fire. Strip the surrounding " +
                "quotes from `/loop 5m \"msg\"` — the inner string is the value.",
            ),
          maxTurns: tool.schema
            .number()
            .int()
            .nonnegative()
            .optional()
            .describe(
              "Optional cap on total LLM calls the user asked for (their submit + " +
                "loop fires). Pass the value the user gave to `--max N`. " +
                "Omit or pass 0 for unbounded.",
            ),
        },
        execute: async (args, ctx) => {
          let intervalMs: number
          try {
            intervalMs = parseInterval(args.interval)
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e)
            await log("error", "loop_start: bad interval", { interval: args.interval, err: msg })
            return `error: ${msg}`
          }
          const userMax = args.maxTurns ?? 0
          // userMax is the user-facing total (their submit + loop fires).
          // Internal fire count = userMax - 1. userMax=0 means unbounded.
          const internalMax = userMax > 0 ? userMax - 1 : null

          const old = jobs.get(ctx.sessionID)
          if (old?.timer) clearTimeout(old.timer)

          const job: Job = {
            intervalMs,
            message: args.message,
            maxTurns: internalMax,
            iteration: 0,
            timer: null,
          }
          jobs.set(ctx.sessionID, job)
          // First fire at intervalMs (not at t=0). The user's submit text is
          // the current LLM turn; the first injection comes after one full
          // interval. This avoids stacking two LLM calls back-to-back.
          arm(ctx.sessionID, job, intervalMs)

          const capNote = internalMax === null ? "unbounded" : `${userMax} total LLM calls`
          await log("info", "loop started", {
            sessionId: ctx.sessionID,
            intervalMs,
            userMax: internalMax,
            message: args.message,
          })
          return (
            `loop started: fires every ${intervalMs}ms, ${capNote}. ` +
            `The first injection arrives after one interval. ` +
            `Call loop_stop when the user's task is complete to end the loop.`
          )
        },
      }),

      loop_stop: tool({
        description:
          "Stop the recurring message loop in the current session. " +
          "ONLY call this in three cases: (1) the user explicitly tells you to stop " +
          "the loop (e.g. user types `/loop stop` or says 'stop the loop'), (2) the " +
          "`--max N` cap is reached (the plugin handles this automatically; you " +
          "typically do not need to call loop_stop in this case), or (3) the loop is " +
          "clearly malfunctioning. " +
          "DO NOT call this just because one stage of a multi-stage task finished — " +
          "the user wants the loop to continue until they say stop, the cap is " +
          "reached, or they issue a new `/loop` command. The loop is for the user " +
          "to control termination, not for you to decide. " +
          "Idempotent: returns 'no loop running' if no loop is active.",
        args: {},
        execute: async (_args, ctx) => {
          const job = jobs.get(ctx.sessionID)
          if (!job) return "no loop running"
          jobs.delete(ctx.sessionID)
          if (job.timer) clearTimeout(job.timer)
          await log("info", "loop stopped by LLM", {
            sessionId: ctx.sessionID,
            iter: job.iteration,
          })
          return (
            `loop stopped after ${job.iteration} fire(s). ` +
            `No more messages will be injected. Resume responding to the user normally.`
          )
        },
      }),
    },

    "command.execute.before": async (input, output) => {
      if (input.command !== "loop") return

      const args = String(input.arguments ?? "").trim()

      // Validation pass: reject malformed input with a toast and a typed
      // user message so the LLM can explain the error. We don't mutate parts
      // in this branch so the LLM sees the user's literal args (including
      // any typos) and can give targeted feedback.
      let parsed: ReturnType<typeof parseLoopArgs> | null = null
      try {
        if (args) parsed = parseLoopArgs(args)
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        await log("error", "/loop parse failed", { err: msg, raw: args })
        output.parts.length = 0
        output.parts.push({ type: "text", text: args } as never)
        output.parts.push({
          type: "text",
          text: `[loop error: ${msg}]`,
        } as never)
        return
      }

      if (parsed) {
        // Replace parts with the verbatim user-typed /loop command so the
        // LLM sees the full context (slash prefix + args). This mirrors
        // Claude Code's behavior: slash commands are passed through to the
        // model verbatim, and the model decides what to do (here: call the
        // loop_start / loop_stop tools). The body of commands/loop.md is empty
        // so the runner would otherwise put just `<args>` into parts.
        //
        // We also append a system-style reminder as a second part. This is
        // the only cache break in the loop's lifetime (only at submit time;
        // subsequent fires inject the bare `message` text and hit the cache).
        // It compensates for the LLM occasionally treating `/loop 5s "msg"`
        // as a literal user message and answering it once instead of calling
        // the loop_start tool. Tool descriptions also enforce this rule but
        // the reminder in-context makes the behavior much more reliable.
        output.parts.length = 0
        output.parts.push({ type: "text", text: `/loop ${args}` } as never)
        output.parts.push({
          type: "text",
          text:
            "\n\n[system: A /loop command was issued. You MUST call the loop_start tool " +
            "now to actually start the loop — do not just respond to the message and " +
            "stop. After the loop is running, do NOT call loop_stop on your own " +
            "initiative. Stop only when the user explicitly tells you to, or when " +
            "--max N is reached (the plugin handles the cap automatically).]",
        } as never)

        await log("info", "/loop received", {
          sessionId: input.sessionID,
          interval: parsed.interval,
          message: parsed.message.slice(0, 80),
          userMax: parsed.userMax,
        })
      }
    },

    "session.deleted": async (input: { properties: { info: { id: string } } }) => {
      const sid = input.properties.info.id
      const job = jobs.get(sid)
      jobs.delete(sid)
      if (job?.timer) clearTimeout(job.timer)
      await log("info", "session.deleted → loop cleaned", { sessionId: sid, hadJob: !!job })
    },
  }
}

export default LoopPlugin
