import {
  AGENT_STATUS_BADGES,
  type AnyEvent,
  agentStatusState,
  clip,
  type ExtensionAPI,
  type Message,
  plural,
  type SubagentInfo,
  serverToolView,
  subagentStateText,
  subagentTranscriptText,
  DEFAULT_THEME_GLYPHS as symbols,
  type ToolCallView,
  type ToolResult,
  type ToolResultMessage,
  textCells,
  toolResultText,
  type ViewDefinition,
  type ViewKey,
  type ViewLine,
  type ViewRenderOptions,
  type ViewSegment,
} from "@amira/api"
import { callKids, elapsed, subagentOwnMessages, usageText } from "@amira/api/internal/subagent-transcript"

interface SubagentData {
  sessionId: string
}

interface Streaming {
  text: string
  thinking: boolean
}

function live(info: SubagentInfo): boolean {
  return (
    info.status === "running" ||
    info.status === "queued" ||
    info.status === "idle" ||
    info.status === "paused"
  )
}

function badge(info: SubagentInfo, opts: ViewRenderOptions, pad = false): ViewSegment[] {
  const state = agentStatusState(info)
  const fallback = AGENT_STATUS_BADGES[state]
  const label = pad ? fallback.label.padEnd(7) : fallback.label
  return (
    opts.statusBadge?.(state, pad ? { pad: true } : undefined) ?? [
      { kind: fallback.role, text: `${fallback.symbol} ${label}` },
    ]
  )
}

function stats(info: SubagentInfo, opts: ViewRenderOptions): ViewSegment[] {
  const separator = opts.glyphs?.separator ?? symbols.separator
  const timed = info.durationMs !== undefined || info.startedAt !== undefined
  const when = info.status === "queued" || !timed ? "" : ` ${separator} ${elapsed(info, opts.now)}`
  return [{ kind: "muted", text: `${when} ${separator} ${usageText(info, separator)}` }]
}

function blockText(message: Message): string {
  return message.content
    .map((b) => (b.type === "text" ? b.text : b.type === "image" ? "[image]" : ""))
    .join("\n")
}

/** The same argument priorities as the frontend's generic tool summary. */
function summarizeArgs(args: Record<string, unknown>, opts: ViewRenderOptions): string {
  const glyphs = opts.glyphs ?? symbols
  const primary = ["path", "file_path", "filePath", "command", "pattern", "url", "query", "prompt", "name"]
  const scalars = Object.entries(args).filter(
    ([, v]) => typeof v === "string" || typeof v === "number" || typeof v === "boolean",
  )
  let lead = scalars.findIndex(([k]) => primary.includes(k))
  if (lead === -1) lead = scalars.findIndex(([, v]) => typeof v === "string")
  const oneLine = (v: unknown) => String(v).replace(/\s+/g, " ").trim()
  const parts = scalars.flatMap(([k, v], i) =>
    i === lead ? [] : [`${k}=${clip(oneLine(v), 24, glyphs.more)}`],
  )
  if (lead !== -1) parts.unshift(oneLine(scalars[lead]![1]))
  return clip(parts.join(` ${glyphs.separator} `), 80, glyphs.more)
}

/** A tool row's tree arm without the host's renderer, drawn like the host's: `├─` / `└─`. */
const arm = (last: boolean) => `${last ? symbols.treeLast : symbols.treeBranch}${symbols.rule}`

function toolLines(name: string, call: ToolCallView, opts: ViewRenderOptions, last: boolean): ViewLine[] {
  if (opts.renderTool) return opts.renderTool(name, call, opts.toolDetail ?? "summary", { last })
  const summary = summarizeArgs(call.args, opts)
  const rows = call.text.trim().split("\n")
  const mark = call.rejected
    ? symbols.toolInterrupted
    : call.result.isError
      ? symbols.toolFailed
      : symbols.toolDone
  const result = `${mark} ${rows[0] || "no output"}${rows.length > 1 ? ` (+${plural(rows.length - 1, "line")})` : ""}`
  const head = `${arm(last)}${name}${summary ? ` ${summary}` : ""}`
  if (textCells(head) + 2 + textCells(result) <= opts.width)
    return [{ kind: "text", text: `${head}  ${result}` }]
  return [
    { kind: "text", text: head },
    { kind: "muted", text: `${last ? " " : symbols.treePipe} ${result}` },
  ]
}

function replyLines(text: string, opts: ViewRenderOptions): ViewLine[] {
  return (
    opts.renderReply?.(text) ??
    text
      .trim()
      .split("\n")
      .map((row) => ({ kind: "text", text: row ? symbols.assistant + row : "" }))
  )
}

/** A child's own transcript, omitting the parent history copied into a fork. */
function transcriptLines(
  info: SubagentInfo,
  messages: readonly Message[],
  kids: SubagentInfo[],
  opts: ViewRenderOptions,
  started: (toolCallId: string) => { startedAt: number; partial?: ToolResult } | undefined,
): ViewLine[] {
  const own = subagentOwnMessages(info, messages)
  const first = own[0]
  const task = first?.role === "user" ? (first.display?.text || blockText(first)).trim() : info.task
  const out: ViewLine[] = [
    {
      kind: "user-message",
      text: task || "(no task)",
      ...(first?.role === "user" && first.display?.note ? { note: first.display.note } : {}),
    },
  ]
  const results = new Map<string, ToolResultMessage>()
  for (const message of own) if (message.role === "toolResult") results.set(message.toolCallId, message)
  const rest = [...kids]
  const state = agentStatusState(info)
  const unstarted = (name: string, args: Record<string, unknown>): ViewLine => {
    const summary = summarizeArgs(args, opts)
    return {
      kind: "segments",
      parts: [
        ...badge(info, opts),
        { kind: "text", text: ` ${name}` },
        ...(summary ? [{ kind: "muted" as const, text: ` ${summary}` }] : []),
      ],
    }
  }
  const kidLine = (kid: SubagentInfo, indent: string): ViewLine => ({
    kind: "segments",
    parts: [
      { kind: "text", text: indent },
      ...badge(kid, opts, true),
      { kind: "text", text: ` ${kid.title} ` },
      {
        kind: "muted",
        text: `${opts.glyphs?.separator ?? symbols.separator} ${kid.role} ${opts.glyphs?.separator ?? symbols.separator} ${kid.id}`,
      },
      ...stats(kid, opts),
      { kind: "text", text: " " },
      {
        kind: "muted",
        text: `${opts.glyphs?.separator ?? symbols.separator} ${kid.task.replace(/\s+/g, " ").trim()}`,
      },
    ],
  })
  const blocks = own.flatMap((message) =>
    message.role === "assistant"
      ? message.content.filter(
          (block) =>
            block.type === "toolCall" ||
            block.type === "serverTool" ||
            (block.type === "thinking" && block.text.trim()) ||
            (block.type === "text" && block.text.trim()),
        )
      : [],
  )
  let pending: { name: string; call: ToolCallView; last: boolean }[] = []
  const flush = () => {
    if (!pending.length) return
    out.push(
      ...(opts.renderTools?.(pending, opts.toolDetail ?? "summary", { last: pending.at(-1)!.last }) ??
        pending.flatMap(({ name, call, last }) => toolLines(name, call, opts, last))),
    )
    pending = []
  }
  const finished = (name: string, call: ToolCallView, last: boolean) => {
    pending.push({ name, call, last })
  }
  let previous: "tool" | "reply" | "thinking" | "user" = "user"
  for (const [index, block] of blocks.entries()) {
    const kind = block.type === "text" ? "reply" : block.type === "thinking" ? "thinking" : "tool"
    if (kind !== "tool") flush()
    if (kind !== "tool" || previous !== "tool") out.push({ kind: "text", text: "" })
    previous = kind
    const next = blocks[index + 1]
    const last = !next || next.type === "text" || next.type === "thinking"
    if (block.type === "thinking") {
      const hint = opts.toolDetail === "full" ? "" : "  Ctrl+O to expand"
      out.push({ kind: "muted", text: `${symbols.thought} Thought${hint}` })
      if (opts.toolDetail === "full") {
        const pipe = opts.glyphs?.treePipe ?? symbols.treePipe
        for (const row of block.text.trim().split("\n"))
          out.push({ kind: "muted", text: row.trim() ? `  ${pipe} ${row}` : `  ${pipe}` })
      }
    } else if (block.type === "text") {
      out.push(...replyLines(block.text, opts))
    } else if (block.type === "serverTool") {
      if (block.status === "running" && live(info)) {
        flush()
        const execution = started(block.id)
        if (state !== "working" && execution?.startedAt === undefined)
          out.push(unstarted(block.name, block.input))
        else
          out.push(
            ...(opts.renderRunningTool?.(block.name, { args: block.input, ...execution }, { last }) ?? [
              {
                kind: "text",
                text: `${arm(last)}${block.name}  running`,
              },
            ]),
          )
      } else finished(block.name, serverToolView(block), last)
    } else if (block.type === "toolCall") {
      const result = results.get(block.id)
      if (result) {
        finished(
          block.name,
          {
            args: block.args,
            result: {
              content: result.content,
              isError: result.isError,
              ...(result.details !== undefined ? { details: result.details } : {}),
            },
            text: toolResultText(result),
            ...(result.rejected ? { rejected: result.rejected } : {}),
          },
          last,
        )
      } else if (live(info)) {
        flush()
        const execution = started(block.id)
        // A pause can retain a model's tool call before execution reaches its gate.
        if (state !== "working" && execution?.startedAt === undefined)
          out.push(unstarted(block.name, block.args))
        else
          out.push(
            ...(opts.renderRunningTool?.(block.name, { args: block.args, ...execution }, { last }) ?? [
              {
                kind: "text",
                text: `${arm(last)}${block.name}${summarizeArgs(block.args, opts) ? ` ${summarizeArgs(block.args, opts)}` : ""}  running`,
              },
            ]),
          )
      } else {
        finished(
          block.name,
          {
            args: block.args,
            result: { content: [], isError: true },
            text: "no result",
            rejected: "aborted",
          },
          last,
        )
      }
      if (block.name === "agent") {
        flush()
        for (const kid of callKids(rest, block))
          out.push(kidLine(kid, `  ${last ? " " : (opts.glyphs?.treePipe ?? symbols.treePipe)}  `))
      }
    }
  }
  flush()
  const tail = out.at(-1)
  if (tail?.kind !== "text" || tail.text !== "") out.push({ kind: "text", text: "" })
  for (const kid of rest) out.push(kidLine(kid, ""))
  if (rest.length) out.push({ kind: "text", text: "" })
  return out
}

/** Live child state belongs to the extension; the frontend owns input, scrolling and dialogs. */
export function subagentView(api: ExtensionAPI): ViewDefinition<SubagentData> {
  const streams = new Map<string, Streaming>()
  const started = new Map<string, { startedAt: number; partial?: ToolResult }>()
  const toolKey = (sessionId: string, toolCallId: string) => `${sessionId}\0${toolCallId}`
  let shown: SubagentData | undefined
  const infoFor = (data: SubagentData) =>
    api
      .session()
      ?.subagents()
      .find((s) => s.id === data.sessionId)
  const remember = (id: string, stream: Streaming) => {
    streams.set(id, stream)
    // Keep transient state bounded, even if a child never delivers its final event.
    if (streams.size > 128) streams.delete(streams.keys().next().value!)
  }
  const onEvent = (event: AnyEvent) => {
    if (event.parentSessionId !== undefined) {
      switch (event.type) {
        case "tool.execute.start":
          started.set(toolKey(event.sessionId, event.data.toolCallId), { startedAt: event.ts })
          if (started.size > 128) started.delete(started.keys().next().value!)
          break
        case "tool.execute.update": {
          const key = toolKey(event.sessionId, event.data.toolCallId)
          started.set(key, {
            ...started.get(key),
            startedAt: started.get(key)?.startedAt ?? event.ts,
            partial: event.data.partial,
          })
          if (started.size > 128) started.delete(started.keys().next().value!)
          break
        }
        case "tool.execute.end":
          started.delete(toolKey(event.sessionId, event.data.toolCallId))
          break
        case "message.start":
          remember(event.sessionId, { text: "", thinking: false })
          break
        case "message.delta": {
          const stream = streams.get(event.sessionId) ?? { text: "", thinking: false }
          if (event.data.kind === "text") {
            stream.text += event.data.text
            stream.thinking = false
          } else if (event.data.kind === "thinking") stream.thinking = true
          remember(event.sessionId, stream)
          break
        }
        case "message.end":
        case "turn.end":
          streams.delete(event.sessionId)
          break
      }
    }
    let changed = false
    if (
      (event.type === "session.start" || event.type === "session.end") &&
      event.parentSessionId === undefined
    ) {
      changed = streams.size > 0
      streams.clear()
      started.clear()
    }
    if (event.type === "subagent.end") streams.delete(event.data.childSessionId)
    if (
      event.parentSessionId !== undefined ||
      event.type === "subagent.start" ||
      event.type === "subagent.end" ||
      event.type === "subagent.state" ||
      changed
    )
      api.requestRender()
  }
  api.on("tool.execute.start", onEvent)
  api.on("tool.execute.update", onEvent)
  api.on("tool.execute.end", onEvent)
  api.on("message.start", onEvent)
  api.on("message.delta", onEvent)
  api.on("message.end", onEvent)
  api.on("turn.end", onEvent)
  api.on("subagent.start", onEvent)
  api.on("subagent.end", onEvent)
  api.on("subagent.state", onEvent)
  api.on("ui.request", onEvent)
  api.on("ui.resolved", onEvent)
  api.on("session.start", onEvent)
  api.on("session.end", onEvent)
  const switchTo = (data: SubagentData, step: number) => {
    const list = api.session()?.subagents() ?? []
    if (!list.length) return
    const index = list.findIndex((s) => s.id === data.sessionId)
    data.sessionId =
      index === -1
        ? (step < 0 ? list.at(-1)! : list[0]!).id
        : list[(index + step + list.length) % list.length]!.id
  }
  const navigation: ViewKey<SubagentData>[] = [
    { key: "left", label: "switch", run: (data) => switchTo(data, -1) },
    { key: "right", label: "switch", run: (data) => switchTo(data, 1) },
    // Tab and Shift+Tab switch too, without a footer item of their own.
    { key: "tab", label: "", run: (data) => switchTo(data, 1) },
    { key: "shift-tab", label: "", run: (data) => switchTo(data, -1) },
  ]
  return {
    kind: "subagent",
    needsTab: true,
    scrollKey: (data) => data.sessionId,
    title(data, opts) {
      shown = data
      const info = infoFor(data)
      // What it is and how it goes first; its role and id are cut first on a narrow screen.
      return info
        ? {
            kind: "segments",
            parts: [
              ...badge(info, opts),
              { kind: "text", text: ` ${info.title}` },
              ...stats(info, opts),
              {
                kind: "muted",
                text: ` ${opts.glyphs?.separator ?? symbols.separator} ${info.role} ${opts.glyphs?.separator ?? symbols.separator} ${info.id}`,
              },
            ],
          }
        : { kind: "warning", text: `No sub-agent ${data.sessionId} in this session.` }
    },
    titleAside(data) {
      const list = api.session()?.subagents() ?? []
      const index = list.findIndex((s) => s.id === data.sessionId)
      return index < 0 ? "" : `${index + 1} of ${list.length}`
    },
    header(data, opts) {
      const info = infoFor(data)
      return info
        ? [
            {
              kind: "muted",
              text: `  ${clip(`task: ${info.task.replace(/\s+/g, " ").trim()}`, Math.max(1, opts.width - 2), opts.glyphs?.more ?? symbols.more)}`,
            },
          ]
        : []
    },
    render(data, opts) {
      const session = api.session()
      const list = session?.subagents() ?? []
      const info = list.find((s) => s.id === data.sessionId)
      if (!info) return [{ kind: "muted", text: "Sub-agent is no longer available. Press Esc to close." }]
      const out = transcriptLines(
        info,
        session?.subagentMessages(info.id) ?? [],
        list.filter((s) => s.parentSessionId === info.id),
        opts,
        (toolCallId) => started.get(toolKey(info.id, toolCallId)),
      )
      const stream = streams.get(info.id)
      if (stream?.text.trim()) out.push(...replyLines(stream.text, opts), { kind: "text", text: "" })
      else if (stream?.thinking) {
        out.push(
          { kind: "segments", parts: [{ kind: "spinner" }, { kind: "shimmer", text: " Thinking" }] },
          { kind: "text", text: "" },
        )
      }
      // The view's title already owns live state; do not duplicate it in the transcript.
      if (!live(info)) {
        const state = agentStatusState(info)
        if (info.error && state !== "done")
          out.push({
            kind: state === "stopped" ? "warning" : "error",
            text: `${state === "stopped" ? (opts.glyphs?.statusStopped ?? AGENT_STATUS_BADGES.stopped.symbol) : (opts.glyphs?.error ?? symbols.error)} ${info.error}`,
          })
        else if (info.note && state === "stopped")
          out.push({
            kind: "warning",
            text: `${opts.glyphs?.interrupted ?? symbols.interrupted} ${subagentStateText(info)}: ${info.note}`,
          })
        else
          out.push({
            kind: state === "stopped" ? "warning" : "muted",
            text: `${(opts.glyphs?.rule ?? symbols.rule).repeat(2)} ${subagentStateText(info)} ${(opts.glyphs?.rule ?? symbols.rule).repeat(2)}`,
          })
      }
      return out
    },
    get keys() {
      const list = api.session()?.subagents() ?? []
      const info = shown && list.find((s) => s.id === shown!.sessionId)
      return [
        ...(list.length > 1 ? navigation : []),
        ...(info && live(info)
          ? [
              {
                key: "x",
                label: "stop",
                run: (data: SubagentData, view) => {
                  const target = infoFor(data)
                  if (!target || !live(target)) return
                  void view
                    .confirm(`Stop ${target.title} (${target.role} ${target.id})?`, {
                      yes: "stops it",
                      no: "keeps it running",
                    })
                    .then((yes) => {
                      if (yes) api.session()?.stopSubagent(target.id)
                      view.requestRender()
                    })
                },
              } satisfies ViewKey<SubagentData>,
            ]
          : []),
        ...(info
          ? [
              {
                key: "p",
                label: "print",
                run: (data: SubagentData, view) => {
                  const session = api.session()
                  const all = session?.subagents() ?? []
                  const target = all.find((s) => s.id === data.sessionId)
                  if (!target) return
                  const text = subagentTranscriptText(target, session?.subagentMessages(target.id) ?? [], all)
                  view.close()
                  view.print(text)
                },
              } satisfies ViewKey<SubagentData>,
            ]
          : []),
      ]
    },
  }
}
