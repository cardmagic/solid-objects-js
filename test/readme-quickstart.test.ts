import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8")
const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8")
const packageDefinition = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { engines: { node: string } }

const sourceHooks = fileURLToPath(new URL("./support/register-source-hooks.mjs", import.meta.url))
const tenMinuteHold = "const HOLD_MILLISECONDS = 10 * 60 * 1000"
const successfulHold = "{ held: true, available: 0 }"
const refusedHold = "{ held: false, available: 0 }"

function section(heading: string): string {
  const start = readme.indexOf(`\n## ${heading}\n`)
  if (start === -1) throw new Error(`README has no "## ${heading}" section`)
  const end = readme.indexOf("\n## ", start + 1)
  return readme.slice(start, end === -1 ? undefined : end)
}

function fencedBlocks(source: string, language: string): string[] {
  const pattern = new RegExp(`^\`\`\`${language}\\n([\\s\\S]*?)^\`\`\`$`, "gm")
  return [...source.matchAll(pattern)].map((match) => match[1] ?? "")
}

function prose(source: string): string {
  return source
    .replace(/^```[^\n]*\n[\s\S]*?^```$/gm, "")
    .replace(/\s+/g, " ")
    .trim()
}

function occurrences(text: string, fragment: string): number {
  return text.split(fragment).length - 1
}

const installation = section("Installation")
const ticketHold = section("An expiring ticket hold")

describe("README installation", () => {
  it("creates an ES module package in an empty directory and pins a released version", () => {
    const [setup] = fencedBlocks(installation, "bash")
    const pinned = setup?.match(/^npm install solid-objects@(\d+\.\d+\.\d+)$/m)?.[1]

    expect(pinned).toBeDefined()
    expect(setup).toBe(
      [
        "mkdir ticket-demo && cd ticket-demo",
        "npm init -y",
        "npm pkg set type=module",
        `npm install solid-objects@${pinned}`,
        "",
      ].join("\n"),
    )
    expect(changelog).toMatch(new RegExp(`^## ${pinned?.replaceAll(".", "\\.")} - `, "m"))
  })

  it("states the prerequisites of the package", () => {
    const text = prose(installation)

    expect(packageDefinition.engines.node).toBe(">=24.4.0")
    expect(text).toContain("ESM-only")
    expect(text).toContain("Node.js 24.4 or newer")
    expect(text).toContain("TypeScript 5.9 or newer")
    expect(text).toContain("Node's built-in SQLite driver")
    expect(text).toContain("No extra database package is required.")
  })

  it("does not send the reader to the packaged counter quickstart", () => {
    expect(installation).not.toContain("solid-objects quickstart")
    expect(installation).not.toMatch(/addition|counter/i)
  })
})

describe("README ticket hold", () => {
  it("names the output of the first and the next hold commands", () => {
    const text = prose(ticketHold)

    expect(text).toContain("new or empty `tickets.sqlite3`")
    expect(text).toContain(`Exactly one of them is \`${successfulHold}\``)
    expect(text).toContain(`the other is \`${refusedHold}\``)
    expect(text).toContain("Either buyer may get the hold.")
    expect(text).toContain(`prints \`${refusedHold}\` for both buyers`)
    expect(text).toContain("delete `tickets.sqlite3` to start over")
    expect(text).toContain("The hold runs in the caller; the worker only runs the reminder.")
  })

  it("describes the reminder that survives a worker restart", () => {
    const [script] = fencedBlocks(ticketHold, "javascript")
    const text = prose(ticketHold)

    expect(script).toContain(tenMinuteHold)
    expect(script).toContain("}).expire({ buyer })")
    expect(text).toContain("ten-minute expiry")
    expect(text).toContain("Stop the worker process before the deadline and restart it afterwards")
    expect(text).toContain("After the reminder runs, available is `1` again.")
  })

  it("keeps the local-only authorization note", () => {
    const text = prose(ticketHold)

    expect(text).toContain("The authorization callbacks above are for this local example only.")
    expect(text).toContain(
      "Production policies must bind actor IDs and operations to the authenticated user or tenant.",
    )
  })

  it("contains no fit-check copy in the first-run sections", () => {
    for (const source of [installation, ticketHold]) {
      expect(source).not.toMatch(/when to use|choose solid objects when|transaction is better/i)
    }
  })
})

type Finished = { code: number | null; output: string }
type Worker = { child: ChildProcess; finished: Promise<Finished> }

describe("README ticket-sale.mjs", () => {
  let directory: string
  const workers: Worker[] = []

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "readme-quickstart-"))
  })

  afterEach(async () => {
    for (const worker of workers.splice(0)) {
      worker.child.kill("SIGKILL")
      await worker.finished
    }
    await rm(directory, { recursive: true, force: true })
  })

  async function saveScript(options: { holdMilliseconds?: number } = {}): Promise<void> {
    const [script] = fencedBlocks(ticketHold, "javascript")
    if (!script?.includes(tenMinuteHold)) throw new Error("README has no ten-minute hold")
    const holdMilliseconds = options.holdMilliseconds ?? 10 * 60 * 1000
    const source = script.replace(tenMinuteHold, `const HOLD_MILLISECONDS = ${holdMilliseconds}`)
    await writeFile(join(directory, "ticket-sale.mjs"), source)
  }

  function start(command: "hold" | "work"): ChildProcess {
    return spawn(
      process.execPath,
      [
        "--experimental-transform-types",
        "--disable-warning=ExperimentalWarning",
        "--import",
        sourceHooks,
        "ticket-sale.mjs",
        command,
      ],
      { cwd: directory, stdio: ["ignore", "pipe", "pipe"] },
    )
  }

  function finished(child: ChildProcess): Promise<Finished> {
    let output = ""
    let errors = ""
    child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString()))
    child.stderr?.on("data", (chunk: Buffer) => (errors += chunk.toString()))
    return new Promise((resolve) => {
      child.once("close", (code) => {
        if (code !== null && code !== 0) process.stderr.write(errors)
        resolve({ code, output })
      })
    })
  }

  function hold(): Promise<Finished> {
    return finished(start("hold"))
  }

  function startWorker(): Worker {
    const child = start("work")
    const worker = { child, finished: finished(child) }
    workers.push(worker)
    return worker
  }

  function schedulerIsRunning(worker: ChildProcess): boolean {
    const path = join(directory, "tickets.sqlite3")
    if (!existsSync(path)) return false
    const database = new DatabaseSync(path, { readOnly: true })
    try {
      const row = database
        .prepare(
          `SELECT 1 FROM solid_objects_processes
           WHERE host_process_id = ? AND kind = 'reminder_scheduler'
             AND shutdown_state = 'running'`,
        )
        .get(worker.pid ?? -1)
      return row !== undefined
    } finally {
      database.close()
    }
  }

  function isStartupError(error: unknown): error is Error {
    return (
      error instanceof Error &&
      /no such table|no such column|database is locked/.test(error.message)
    )
  }

  function probeScheduler(worker: ChildProcess): { running: boolean; startupError?: Error } {
    try {
      return { running: schedulerIsRunning(worker) }
    } catch (error) {
      if (!isStartupError(error)) throw error
      return { running: false, startupError: error }
    }
  }

  async function waitUntilRunning(worker: ChildProcess): Promise<void> {
    const deadline = Date.now() + 20_000
    let startupError: Error | undefined
    while (Date.now() <= deadline) {
      if (worker.exitCode !== null || worker.signalCode !== null) {
        throw new Error("The worker stopped before it started to run")
      }
      const probe = probeScheduler(worker)
      if (probe.running) return
      startupError = probe.startupError ?? startupError
      await sleep(100)
    }
    throw new Error("The worker did not start to run", { cause: startupError })
  }

  it("gives the seat to one buyer on the first run and to no buyer on the next run", async () => {
    await saveScript()

    const first = await hold()
    expect(first.code).toBe(0)
    expect(occurrences(first.output, successfulHold)).toBe(1)
    expect(occurrences(first.output, refusedHold)).toBe(1)
    expect(first.output).toMatch(/^\[\s*\{[^}]*\},\s*\{[^}]*\}\s*\]\s*$/)

    const next = await hold()
    expect(next.code).toBe(0)
    expect(occurrences(next.output, successfulHold)).toBe(0)
    expect(occurrences(next.output, refusedHold)).toBe(2)
  }, 30_000)

  it("starts a worker that stops cleanly on SIGTERM", async () => {
    await saveScript()
    const worker = startWorker()

    await waitUntilRunning(worker.child)
    worker.child.kill("SIGTERM")

    expect((await worker.finished).code).toBe(0)
  }, 30_000)

  it("runs the reminder in a worker that stops before the deadline and starts again after it", async () => {
    const holdMilliseconds = 15_000
    await saveScript({ holdMilliseconds })
    const firstWorker = startWorker()
    await waitUntilRunning(firstWorker.child)

    const earliestDeadline = Date.now() + holdMilliseconds
    const first = await hold()
    const latestDeadline = Date.now() + holdMilliseconds
    expect(occurrences(first.output, successfulHold)).toBe(1)

    firstWorker.child.kill("SIGTERM")
    expect((await firstWorker.finished).code).toBe(0)
    expect(Date.now()).toBeLessThan(earliestDeadline)

    await sleep(Math.max(0, latestDeadline + 250 - Date.now()))
    const withoutWorker = await hold()
    expect(withoutWorker.code).toBe(0)
    expect(occurrences(withoutWorker.output, refusedHold)).toBe(2)

    const secondWorker = startWorker()
    await waitUntilRunning(secondWorker.child)
    const deadline = Date.now() + 30_000
    let released = false
    while (!released && Date.now() < deadline) {
      const next = await hold()
      expect(next.code).toBe(0)
      released = occurrences(next.output, successfulHold) === 1
    }

    expect(released).toBe(true)
  }, 90_000)
})
