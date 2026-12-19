import { statSync } from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import type { PermissionMode, ReasoningEffort } from "@amira/api"

export interface CliArgs {
  prompt?: string
  print: boolean
  json: boolean
  /** Merge adjacent text, thinking and tool-call deltas in JSON output. */
  jsonCoalesce: boolean
  /** Write JSONL events to this file instead of stdout (--json-out). */
  jsonOut?: string
  model?: string
  thinking?: ReasoningEffort
  personality?: string
  systemPromptFile?: string
  appendSystemPrompt?: string
  /** Model calls per turn; 0 means unlimited. Unset: from settings. */
  maxSteps?: number
  cwd: string
  extensions: string[]
  noBuiltins: boolean
  /** Load no extension packages this run (--no-packages). */
  noPackages: boolean
  /** Resume the most recent session in cwd. */
  continue: boolean
  /** Resume this session id; "" means list the sessions to pick from. */
  resume?: string
  /** Which shell tools the model gets on Windows (D68). Unset: from settings. */
  shell?: ShellMode
  /** Tools hidden from the model (D70). Unset: from settings. */
  disabledTools?: string[]
  /** The permission mode to start in (--permission-mode). Unset: from settings, else auto. */
  permissionMode?: PermissionMode
  /** Start with ultra sub-agents mode on (--ultra-subagents), whatever settings say. */
  ultraSubagents?: boolean
  help: boolean
  version: boolean
  /** Legacy UI mode request: --inline shows a removal notice; --fullscreen is a no-op. */
  mode?: "fullscreen" | "inline"
  /** Headless JSONL protocol on stdin and stdout. */
  rpc: boolean
  /** Print the JSON Schema of the rpc protocol and exit. */
  rpcSchema: boolean
}

export type ShellMode = "auto" | "bash" | "powershell"

export class UsageError extends Error {}

export const USAGE = `Usage: amira [options] [prompt]

Without --print, opens the interactive UI; a prompt becomes the first message.

Options:
  -p, --print           Run one turn non-interactively and print the reply
      --json            With --print, write every event as a JSON line to stdout
      --json-out <path> With --print, write ASCII-only JSONL events to this file
      --json-coalesce   With --json, merge consecutive message deltas into larger chunks
      --rpc             Headless mode: JSONL commands on stdin, responses and
                        events on stdout (see --rpc-schema)
      --rpc-schema      Print the JSON Schema of the --rpc protocol
  -m, --model <ref>     Model as provider/model (default: $AMIRA_MODEL, then
                        "model" in settings.json, then the first model of the
                        only configured provider)
      --thinking <level>
                        Reasoning effort: low, medium, high, xhigh or max
                        (overrides settings; no configured effort sends none)
      --personality <name>
                        Choose candid, pragmatic, friendly, a custom name or off
      --system-prompt-file <path>
                        Replace the built-in identity with a text file
                        (relative to where amira is run, not to --cwd)
      --append-system-prompt <text>
                        Add text at the end of the system prompt
      --max-steps <n>   Maximum model calls per turn; 0 means unlimited
                        (overrides "agent.maxSteps" in settings.json; default 500)
  -e, --extension <f>   Load an extension file (repeatable; relative to where
                        amira is run, not to --cwd)
      --no-builtins     Do not load the built-in tools
      --no-packages     Do not load installed extension packages (for this run)
  -c, --continue        Resume the most recent session in this directory
  -r, --resume [id]     Resume a session; without an id, list them to pick one
      --shell <mode>    Shell tools on Windows: auto (bash and powershell, the
                        model picks), bash or powershell (default: "shell"
                        in settings.json, else auto)
      --disable-tools <names>
                        Hide tools from the model, comma-separated (repeatable;
                        replaces "tools.disabled" from settings.json)
      --permission-mode <mode>
                        What the model may do without asking: auto (default;
                        asks only where rules and protected files say), edits
                        (changes files, asks before shell commands) or plan
                        (read-only: no file changes, no shell commands). Wins
                        over "permissions.mode" in settings.json; shift+tab
                        cycles it in the UI
      --ultra-subagents Start with ultra sub-agents mode on: wide parallel
                        delegation within "subagents.ultra" limits from
                        settings.json (wins over "subagents.ultra.enabled";
                        /ultra-subagents switches it in a session)
      --fullscreen      Accepted for compatibility; the UI always runs fullscreen
      --inline          Deprecated: runs fullscreen with a notice; use -p for
                        plain output
  -C, --cwd <dir>       Working directory (default: current directory)
  -h, --help            Show this help
  -v, --version         Show the version

Use -- before a prompt that starts with a dash: amira -p -- "-v means verbose?"

Sub-agents run in the background, and their results start a turn of their own.
--print (and --rpc once stdin closes) waits for the ones still running and the
turns their results start before exiting, however long they take (the budget
in settings.json limits them), including up to three resends 10, 30 and 90 s
after a turn with their results fails; ctrl+c stops waiting. Sub-agents still running
at exit are stopped and given up to 5 s to wrap up.

Commands:
  amira update [--check] [--channel stable|next | --version <X.Y.Z>]
                                Check for or install a single-file release update
  amira rollback               Switch to the previous kept single-file version
  amira sessions rm <id>        Delete a stored session and its sub-agent files
  amira provider <command>      Add, edit and remove providers and their keys
                                (see amira provider help)
  amira ext <command>           Install, list, update, remove and search extension
                                packages (see amira ext help)
  amira <name> ...              A command an installed package provides

Settings come from ~/.amira/settings.json, <cwd>/.amira/settings.json and
<cwd>/.amira/settings.local.json (later files win; flags win over all). Provider
baseUrl, apiKeyEnv and headers are only read from ~/.amira/settings.json.

Amira has no built-in providers: add each one with amira provider add (or
/provider add in a session), picking the protocol it speaks (openai-chat,
openai-responses, anthropic-messages or google-gemini), its base URL and models.
API keys come from the environment variable a provider names (apiKeyEnv) or from
~/.amira/auth.json: {"<provider>": {"apiKey": "..."}}.
$AMIRA_HOME replaces ~/.amira.`

export function parseCliArgs(
  argv: string[],
  cwd = process.cwd(),
  env: Record<string, string | undefined> = process.env,
): CliArgs {
  let parsed: ReturnType<typeof parse>
  try {
    parsed = parse(optionalResumeValue(argv))
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    throw new UsageError(
      message.includes("--thinking") ? `${message}; levels: low, medium, high, xhigh, max` : message,
    )
  }
  const { values, positionals } = parsed
  const args: CliArgs = {
    print: values.print ?? false,
    json: values.json ?? values["json-out"] !== undefined,
    jsonCoalesce: values["json-coalesce"] ?? false,
    cwd: path.resolve(cwd, values.cwd ?? "."),
    extensions: (values.extension ?? []).map((e) => path.resolve(cwd, e)),
    noBuiltins: values["no-builtins"] ?? false,
    noPackages: values["no-packages"] ?? false,
    continue: values.continue ?? false,
    help: values.help ?? false,
    version: values.version ?? false,
    rpc: values.rpc ?? false,
    rpcSchema: values["rpc-schema"] ?? false,
  }
  if (values["json-out"] !== undefined) args.jsonOut = path.resolve(cwd, values["json-out"])
  if (positionals.length) args.prompt = positionals.join(" ")
  if (values.resume !== undefined) args.resume = values.resume
  if (args.continue && args.resume !== undefined) throw new UsageError("use either --continue or --resume")
  if (values.inline) args.mode = "inline"
  else if (values.fullscreen) args.mode = "fullscreen"
  if (values.shell !== undefined) args.shell = parseShell(values.shell)
  if (values["ultra-subagents"]) args.ultraSubagents = true
  for (const flag of ["personality", "system-prompt-file", "append-system-prompt"] as const) {
    if (values[flag]?.trim() === "") throw new UsageError(`--${flag} requires a non-empty value`)
  }
  if (values.personality) args.personality = values.personality
  if (values["system-prompt-file"]) args.systemPromptFile = path.resolve(cwd, values["system-prompt-file"])
  if (values["append-system-prompt"]) args.appendSystemPrompt = values["append-system-prompt"]
  if (values["max-steps"] !== undefined) {
    const value = values["max-steps"]
    const maxSteps = Number(value)
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(maxSteps)) {
      throw new UsageError(`--max-steps must be a nonnegative integer (0 means unlimited), got "${value}"`)
    }
    args.maxSteps = maxSteps
  }
  if (values.thinking !== undefined) {
    const effort = values.thinking
    if (
      effort !== "low" &&
      effort !== "medium" &&
      effort !== "high" &&
      effort !== "xhigh" &&
      effort !== "max"
    ) {
      throw new UsageError(`--thinking must be low, medium, high, xhigh or max, got "${effort}"`)
    }
    args.thinking = effort
  }
  if (values["permission-mode"] !== undefined) {
    const mode = values["permission-mode"]
    if (mode !== "auto" && mode !== "edits" && mode !== "plan") {
      throw new UsageError(`--permission-mode must be auto, edits or plan, got "${mode}"`)
    }
    args.permissionMode = mode
  }
  if (values["disable-tools"]) {
    args.disabledTools = values["disable-tools"].flatMap((v) =>
      v
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
    )
  }
  const model = values.model ?? env.AMIRA_MODEL
  if (model) args.model = model
  if (args.rpc && (args.print || args.prompt !== undefined)) {
    throw new UsageError("--rpc takes prompts on stdin; it cannot be combined with --print or a prompt")
  }
  if (args.rpc && args.resume === "") {
    throw new UsageError("--rpc cannot pick a session; pass --resume <id>, or send session.resume")
  }
  if (args.jsonOut !== undefined && !args.print) throw new UsageError("--json-out requires --print")
  if (args.json && !args.print) throw new UsageError("--json requires --print")
  if (args.jsonCoalesce && !args.json) throw new UsageError("--json-coalesce requires --json")
  const listing = args.resume === ""
  if (args.print && !args.prompt && !args.help && !args.version && !listing)
    throw new UsageError("--print needs a prompt")
  if (args.print && listing && args.prompt)
    throw new UsageError(
      "with --print, --resume without a session id only lists sessions; pass an id to send a prompt",
    )
  if (values.cwd !== undefined && !isDirectory(args.cwd)) {
    throw new UsageError(`--cwd is not a directory: ${args.cwd}`)
  }
  return args
}

function parseShell(value: string | undefined): ShellMode {
  if (value === undefined || value === "auto") return "auto"
  if (value === "bash" || value === "powershell") return value
  throw new UsageError(`--shell must be auto, bash or powershell, got "${value}"`)
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

/**
 * --resume takes an optional id: a bare flag becomes `--resume=` so parseArgs sees an empty
 * value. A group of boolean short flags ending in r, like -pr, is split first.
 */
function optionalResumeValue(argv: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i]!
    if (a === "--") {
      out.push(...argv.slice(i))
      break
    }
    if (FLAGS_THEN_R.test(a)) {
      out.push(a.slice(0, -1))
      a = "-r"
    }
    const next = argv[i + 1]
    if ((a === "-r" || a === "--resume") && (next === undefined || !SESSION_ID.test(next)))
      out.push("--resume=")
    else out.push(a)
  }
  return out
}

const SESSION_ID = /^s_[\w-]+$/
const FLAGS_THEN_R = /^-[pchv]+r$/

function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      print: { type: "boolean", short: "p" },
      json: { type: "boolean" },
      "json-out": { type: "string" },
      "json-coalesce": { type: "boolean" },
      model: { type: "string", short: "m" },
      thinking: { type: "string" },
      personality: { type: "string" },
      "system-prompt-file": { type: "string" },
      "append-system-prompt": { type: "string" },
      "max-steps": { type: "string" },
      extension: { type: "string", short: "e", multiple: true },
      "no-builtins": { type: "boolean" },
      "no-packages": { type: "boolean" },
      shell: { type: "string" },
      "disable-tools": { type: "string", multiple: true },
      "permission-mode": { type: "string" },
      "ultra-subagents": { type: "boolean" },
      cwd: { type: "string", short: "C" },
      continue: { type: "boolean", short: "c" },
      resume: { type: "string", short: "r" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      inline: { type: "boolean" },
      fullscreen: { type: "boolean" },
      rpc: { type: "boolean" },
      "rpc-schema": { type: "boolean" },
    },
  })
}
