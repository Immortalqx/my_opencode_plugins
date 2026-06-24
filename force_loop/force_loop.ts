import type { Plugin } from "@opencode-ai/plugin"

type Job = {
  intervalMs: number
  message: string
  maxTurns: number | null
  iteration: number
  timer: ReturnType<typeof setTimeout> | null
}

type ParsedArgs = { intervalMs: number; message: string; maxTurns: number | null }

function parseInterval(s: string): number {
  const m = /^(\d+)(s|m|h)?$/.exec(s.trim())
  if (!m) throw new Error(`invalid interval: "${s}" (use 20m / 1h / 30s)`)
  const n = parseInt(m[1], 10)
  const units: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000 }
  return n * (units[m[2] ?? "m"] ?? 60_000)
}

function formatInterval(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`
  return `${Math.round(ms / 3_600_000)}h`
}

function parseArgs(args: string): ParsedArgs {
  const tokens = String(args ?? "").trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) {
    throw new Error('usage: /force_loop <interval> [--max N] "msg"  (default --max 3 = 2 loop fires)')
  }
  const intervalMs = parseInterval(tokens[0])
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
  if (!message) throw new Error('message is required (use /force_loop 20m "msg")')
  // --max N counts the user-submitted prompt too, so internal loop fires
  // (maxTurns) = N - 1. Default --max 3 → 2 internal fires → 3 total LLM
  // calls (user + 2 loop iterations). userMax=1 means only the user-submitted
  // prompt runs and the loop exits immediately.
  const maxTurns = (userMax ?? 3) - 1
  return { intervalMs, message, maxTurns }
}

const jobs = new Map<string, Job>()

const LoopPlugin: Plugin = async ({ client }) => {
  const log = async (level: "info" | "warn" | "error", message: string, extra?: Record<string, unknown>) => {
    try {
      await client.app.log({
        body: { service: "force_loop", level, message, ...(extra ? { extra } : {}) },
      })
    } catch (e) {
      console.error("[force_loop] app.log failed:", e instanceof Error ? e.message : e)
    }
  }

  const toast = async (message: string, variant: "info" | "success" | "warning" | "error" = "info") => {
    try {
      const r = await client.tui.showToast({ body: { message, variant } })
      if (r.error) {
        await log("warn", "showToast API returned error", { err: JSON.stringify(r.error) })
      }
    } catch (e) {
      await log("warn", "showToast call threw", { err: e instanceof Error ? e.message : String(e) })
    }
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
      await log("warn", "session.status: session not in response or unknown type", { sessionId, keys: r.data ? Object.keys(r.data) : null })
      return "unknown"
    } catch (e) {
      await log("warn", "session.status threw", { err: e instanceof Error ? e.message : String(e) })
      return "unknown"
    }
  }

  const getAgent = async (sessionId: string): Promise<string | undefined> => {
    try {
      const r = await client.session.messages({ path: { id: sessionId } })
      if (r.error) {
        await log("warn", "session.messages returned error", { err: JSON.stringify(r.error) })
        return undefined
      }
      const list = r.data ?? []
      const userMsgs = list.filter((m) => (m.info as { role?: string }).role === "user")
      const last = userMsgs[userMsgs.length - 1]
      const agent = (last?.info as { agent?: string } | undefined)?.agent
      await log("info", "getAgent", { sessionId, totalMessages: list.length, userMsgCount: userMsgs.length, agent: agent ?? null })
      return agent
    } catch (e) {
      await log("warn", "session.messages threw", { err: e instanceof Error ? e.message : String(e) })
      return undefined
    }
  }

  await log("info", "force_loop plugin loaded", { ts: Date.now(), opencodeVersion: "1.17.8" })

  const waitForIdle = async (
    sessionId: string,
    maxMs = 30_000,
  ): Promise<"ok" | "timeout" | "stopped" | "unknown"> => {
    const start = Date.now()
    let attempt = 0
    while (Date.now() - start < maxMs) {
      if (!jobs.has(sessionId)) return "stopped"
      attempt++
      const status = await getStatus(sessionId)
      if (status === "idle") {
        await log("info", "waitForIdle ok", { sessionId, attempt, elapsedMs: Date.now() - start })
        return "ok"
      }
      if (status === "unknown") {
        await log("info", "waitForIdle: status unknown, proceed", { sessionId, attempt })
        return "unknown"
      }
      // busy or retry: wait
      await new Promise((r) => setTimeout(r, 500))
    }
    await log("warn", "waitForIdle timeout", { sessionId, attempt, maxMs })
    return "timeout"
  }

  const arm = (sessionId: string, job: Job, delayMs: number) => {
    if (job.timer) clearTimeout(job.timer)
    job.timer = setTimeout(() => {
      void fire(sessionId, job)
    }, delayMs)
  }

  const fire = async (sessionId: string, job: Job) => {
    if (!jobs.has(sessionId)) {
      await log("info", "fire: job gone before start", { sessionId })
      return
    }

    if (job.maxTurns !== null && job.iteration >= job.maxTurns) {
      jobs.delete(sessionId)
      // job.maxTurns is the internal loop-fire count (user --max N - 1).
      // Total LLM calls the user asked for = maxTurns + 1 (their submit + N-1
      // loop fires). Show the user-facing count in the toast.
      const userMax = (job.maxTurns ?? 0) + 1
      await toast(`/force_loop stopped: ran ${userMax}×`)
      await log("info", "force_loop maxTurns reached", { sessionId, iteration: job.iteration, userMax })
      return
    }

    // All fires go through waitForIdle. The slash command runner delivers
    // the loop message to the LLM itself (it calls prompt() right after the
    // command.execute.before hook returns — see packages/opencode/src/session/
    // prompt.ts:1527). That runner-side prompt IS iteration 0, so this timer-
    // driven fire is always iteration >= 1 and the session is busy or just
    // finished when we get here.
    const idleResult = await waitForIdle(sessionId)
    if (!jobs.has(sessionId)) {
      await log("info", "fire: job gone after waitForIdle", { sessionId, idleResult })
      return
    }
    if (idleResult === "timeout") {
      await log("warn", "fire: waitForIdle timeout, rescheduling", { sessionId })
      arm(sessionId, job, job.intervalMs)
      return
    }

    const agent = await getAgent(sessionId)

    try {
      const r = await client.session.prompt({
        path: { id: sessionId },
        body: {
          ...(agent ? { agent } : {}),
          parts: [{ type: "text", text: job.message }],
        },
      })
      if (r.error) {
        await log("warn", "prompt returned error", { err: JSON.stringify(r.error), sessionId })
      } else {
        await log("info", "prompt ok", { sessionId })
      }
    } catch (e) {
      await log("warn", "prompt threw", { err: e instanceof Error ? e.message : String(e), sessionId })
    }

    if (!jobs.has(sessionId)) return
    job.iteration++
    await log("info", "fire ok (force_loop)", { sessionId, iter: job.iteration, agent: agent ?? null })
    // User-facing toast on every successful fire. After this ++,
    // job.iteration is the count of completed loop fires (1 after the first,
    // 2 after the second, …). For users with a cap, show "N/M" where M is
    // the internal loop-fire count (= --max N - 1). For unbounded loops
    // (--max omitted but the user implicitly capped it via the default of
    // 3), maxTurns is always set, so the "M" branch is always taken.
    if (job.maxTurns !== null) {
      await toast(`/force_loop ${job.iteration}/${job.maxTurns}`)
    } else {
      await toast(`/force_loop ${job.iteration}`)
    }
    arm(sessionId, job, job.intervalMs)
  }

  return {
    "command.execute.before": async (input, output) => {
      if (input.command !== "force_loop") return
      await log("info", "hook fired", {
        command: input.command,
        sessionID: input.sessionID,
        arguments: input.arguments,
      })

      const args = String(input.arguments ?? "").trim()
      let parsed: ParsedArgs
      try {
        parsed = parseArgs(args)
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        await log("error", "parse failed", { err: msg, raw: args })
        await toast(`/force_loop error: ${msg}`, "error")
        return
      }

      const old = jobs.get(input.sessionID)
      if (old?.timer) clearTimeout(old.timer)
      jobs.delete(input.sessionID)

      const job: Job = {
        intervalMs: parsed.intervalMs,
        message: parsed.message,
        maxTurns: parsed.maxTurns,
        iteration: 0,
        timer: null,
      }
      jobs.set(input.sessionID, job)
      // Show total LLM-call count up front so the user knows the cap. The
      // internal maxTurns is user --max N - 1, so the user-facing total is
      // maxTurns + 1. The runner's own prompt (their submit) is one of those
      // calls, so the loop fires maxTurns times after the submit.
      const totalCalls = (parsed.maxTurns ?? 0) + 1
      await toast(`/force_loop ${totalCalls}× every ${formatInterval(parsed.intervalMs)}`)
      // Schedule iteration 1 at intervalMs from now. The slash command runner
      // (packages/opencode/src/session/prompt.ts:1527) calls prompt() right
      // after this hook returns and delivers parsed.message to the LLM. That
      // runner-side prompt IS the first time the model sees the loop message.
      // We do NOT fire again at t=0 — that would double-inject and could
      // collide with the runner's own prompt making the session busy.
      arm(input.sessionID, job, job.intervalMs)

      // CRITICAL: in 1.17.8 the runner ALWAYS calls prompt() after this
      // hook returns. We can't suppress the LLM call, but we can REPLACE
      // what the model sees. Mutate parts in place (runner holds the same
      // array reference): clear the slash command's template-resolved
      // text and push the loop's message. The LLM ends up being prompted
      // with exactly the loop message — equivalent to the first iteration
      // injection. Model never sees "5s ping" or an empty prompt.
      //
      // Prefix-cache note: the message text is the SAME string across all
      // iterations, so Anthropic/OpenAI prompt caching sees identical
      // input up to the previous user turn — the system prompt and prior
      // turns stay cacheable. We do NOT inject any system text, tool
      // changes, or extra context that would invalidate the cache.
      output.parts.length = 0
      output.parts.push({ type: "text", text: parsed.message } as never)
      await log("info", "force_loop started", {
        sessionId: input.sessionID,
        intervalMs: parsed.intervalMs,
        maxTurns: parsed.maxTurns,
        msg: parsed.message,
      })
    },
    "session.deleted": async (input: { properties: { info: { id: string } } }) => {
      const sid = input.properties.info.id
      const job = jobs.get(sid)
      jobs.delete(sid)
      if (job?.timer) clearTimeout(job.timer)
      await log("info", "session.deleted → force_loop cleaned", { sessionId: sid, hadJob: !!job })
    },
  }
}

export default LoopPlugin
