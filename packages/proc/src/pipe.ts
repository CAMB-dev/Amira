// A long-lived child process with piped stdio (e.g. an MCP server). Runs in the command worker,
// next to every other spawn with pipes (see `openPipe` in index.ts), or on the calling thread
// when workers are unavailable.

export interface PipeSpec {
  argv: string[]
  cwd: string
  env: Record<string, string>
}

export type PipeEvent =
  | { type: "spawned"; pid: number }
  | { type: "stdout"; data: string }
  | { type: "stderr"; data: string }
  /** The last event. `error`: the process failed to start, or its worker was lost (it may still run). */
  | { type: "exit"; code: number | null; error?: string }

export interface PipeHandle {
  write(data: string): void
  /** Ends stdin, then kills the process tree if it has not exited after `graceMs`. */
  close(graceMs: number): void
}

/**
 * Spawns a piped process on this thread. Frontends should use `openPipe`, which runs it in the
 * command worker: a slow spawn cannot freeze the main thread, and no spawn on another thread
 * can inherit this process's pipes (see `openPipe`).
 */
export function openPipeInline(spec: PipeSpec, emit: (e: PipeEvent) => void): PipeHandle {
  let proc: Bun.Subprocess<"pipe", "pipe", "pipe">
  try {
    proc = Bun.spawn(spec.argv, {
      cwd: spec.cwd,
      env: spec.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
    })
  } catch (err) {
    emit({ type: "exit", code: null, error: err instanceof Error ? err.message : String(err) })
    return { write() {}, close() {} }
  }
  emit({ type: "spawned", pid: proc.pid })
  let exited = false
  // Set with the exit event: nothing follows it, even while a grandchild keeps a pipe open.
  let done = false
  const readers: { cancel(): Promise<void> }[] = []
  const output = (type: "stdout" | "stderr") => (data: string) => {
    if (!done) emit({ type, data })
  }
  const stdout = pump(proc.stdout, readers, output("stdout"))
  const stderr = pump(proc.stderr, readers, output("stderr"))
  proc.exited.then(async (code) => {
    exited = true
    // Deliver the last output before the exit, but don't wait on pipes a grandchild holds open.
    await Promise.race([Promise.all([stdout, stderr]), Bun.sleep(500)])
    done = true
    for (const r of readers) r.cancel().catch(() => {})
    emit({ type: "exit", code })
  })
  return {
    write(data) {
      if (exited) return
      try {
        proc.stdin.write(data)
        proc.stdin.flush()
      } catch {}
    },
    close(graceMs) {
      if (exited) return
      try {
        proc.stdin.end()
      } catch {}
      setTimeout(() => {
        if (!exited) killTree(proc)
      }, graceMs)
    },
  }
}

async function pump(
  stream: ReadableStream<Uint8Array>,
  readers: { cancel(): Promise<void> }[],
  onData: (s: string) => void,
): Promise<void> {
  const decoder = new TextDecoder()
  const reader = stream.getReader()
  readers.push(reader)
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      onData(decoder.decode(value, { stream: true }))
    }
  } catch {}
  const rest = decoder.decode()
  if (rest) onData(rest)
}

/**
 * Launchers such as npx.cmd leave the real server as a grandchild, so kill the whole tree.
 *
 * Order matters on Windows: the parent must stay alive while its descendants are
 * enumerated, or the tree is unfindable and grandchildren are orphaned. Killing the
 * parent the instant taskkill starts races taskkill's own enumeration the same way
 * (measured: grandchild survives even with a 1s delay — enumeration takes longer).
 * So snapshot the descendants of the still-live parent (WMI, off this thread),
 * kill them deepest-first, then the parent. A snapshot failure falls back to
 * taskkill /T, which does its own enumeration under a live parent.
 * Not spawnSync: it would hold up every other command on this thread.
 */
function killTree(proc: Bun.Subprocess) {
  if (process.platform !== "win32") {
    try {
      proc.kill("SIGKILL")
    } catch {}
    return
  }
  void killTreeWindows(proc)
}

async function killTreeWindows(proc: Bun.Subprocess): Promise<void> {
  const descendants = await descendantPids(proc.pid).catch(() => undefined)
  if (descendants === undefined) {
    // No snapshot: let taskkill enumerate the tree under the live parent, then finish.
    try {
      const tk = Bun.spawn(["taskkill", "/PID", String(proc.pid), "/T", "/F"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        windowsHide: true,
      })
      await tk.exited.catch(() => {})
    } catch {}
  } else {
    for (const pid of descendants) {
      try {
        process.kill(pid, "SIGKILL")
      } catch {}
    }
  }
  try {
    proc.kill("SIGKILL")
  } catch {}
}

/**
 * Every descendant of `root` (deepest first), from one WMI process snapshot taken
 * while the parent is alive. Throws when the snapshot cannot be read, so the
 * caller can fall back to taskkill instead of killing only the parent.
 */
async function descendantPids(root: number): Promise<number[]> {
  const ps = Bun.spawn(
    [
      "powershell.exe",
      "-NoProfile",
      "-Command",
      "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress",
    ],
    { stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true },
  )
  const text = await new Response(ps.stdout).text()
  if ((await ps.exited) !== 0 || !text.trim()) throw new Error("process snapshot failed")
  const parsed: unknown = JSON.parse(text)
  const rows = (Array.isArray(parsed) ? parsed : [parsed]) as { ProcessId: number; ParentProcessId: number }[]
  const children = new Map<number, number[]>()
  for (const row of rows) {
    const siblings = children.get(row.ParentProcessId)
    if (siblings) siblings.push(row.ProcessId)
    else children.set(row.ParentProcessId, [row.ProcessId])
  }
  const out: number[] = []
  const walk = (pid: number) => {
    for (const child of children.get(pid) ?? []) {
      walk(child)
      out.push(child)
    }
  }
  walk(root)
  return out
}
