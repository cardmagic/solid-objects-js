import { execFile, spawn, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { existsSync, readFileSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { afterEach, beforeEach, describe, expect, it } from "vitest"

const run = promisify(execFile)
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8")
const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8")
const packageDefinition = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { engines: { node: string }; scripts: Record<string, string> }
const continuousIntegration = readFileSync(
  new URL("../.github/workflows/ci.yml", import.meta.url),
  "utf8",
)
const recoveryDemo = readFileSync(
  new URL("../examples/failure-recovery/demo.ts", import.meta.url),
  "utf8",
)
const recoveryWorker = readFileSync(
  new URL("../examples/failure-recovery/worker.ts", import.meta.url),
  "utf8",
)
const raceConditionsTest = readFileSync(
  new URL("./guide-race-conditions.test.ts", import.meta.url),
  "utf8",
)
const nodeArguments = [
  "--experimental-transform-types",
  "--disable-warning=ExperimentalWarning",
  "--import",
  fileURLToPath(new URL("./support/register-source-hooks.mjs", import.meta.url)),
]
const tenMinuteHold = "const HOLD_MILLISECONDS = 10 * 60 * 1000"
const winningHold = "{ held: true, available: 0 }"
const losingHold = "{ held: false, available: 0 }"
const fitCheckCopy = /when to use|choose solid objects|when a transaction is better|fit check/i
const competitorNames = /Restate|DBOS|RivetKit|Graphile|Temporal|BullMQ|Orleans|Akka|Dapr/
const removedCatalog = [
  "elegantly fit anything",
  "Ticket holds and reservations",
  "Multiplayer games and shared rooms",
  "Shopping carts and checkout recovery",
  "Low-rate quotas and account limits",
  "Session expiration",
  "Job leases and workflows",
  "Connected devices",
  "Collaborative documents",
  "And so much more",
]
const probeBusyTimeoutMilliseconds = 5_000

function section(heading: string): string {
  const start = readme.indexOf(`\n## ${heading}\n`)
  if (start === -1) throw new Error(`README.md has no "${heading}" section`)
  const end = readme.indexOf("\n## ", start + 1)
  return readme.slice(start, end === -1 ? undefined : end)
}

function prose(markdown: string): string {
  return markdown
    .replace(/^```[^\n]*\n[\s\S]*?^```$/gm, "")
    .replace(/\s+/g, " ")
    .trim()
}

function codeBlocks(markdown: string, language: string): string[] {
  return [...markdown.matchAll(new RegExp(`^\`\`\`${language}\\n([\\s\\S]*?)^\`\`\`$`, "gm"))].map(
    (match) => match[1] ?? "",
  )
}

function workflowJob(name: string): string {
  const start = continuousIntegration.indexOf(`\n  ${name}:\n`)
  if (start === -1) throw new Error(`ci.yml has no "${name}" job`)
  const next = continuousIntegration.slice(start + 1).search(/\n {2}[\w-]+:\n/)
  return continuousIntegration.slice(start, next === -1 ? undefined : start + 1 + next)
}

function occurrences(text: string, fragment: string): number {
  return text.split(fragment).length - 1
}

function count(database: DatabaseSync, sql: string): number {
  return Number(database.prepare(sql).get()?.count)
}

function readDatabase<Result>(path: string, read: (database: DatabaseSync) => Result): Result {
  const database = new DatabaseSync(path, {
    readOnly: true,
    timeout: probeBusyTimeoutMilliseconds,
  })
  try {
    return read(database)
  } finally {
    database.close()
  }
}

const installation = section("Installation")
const ticketHold = section("An expiring ticket hold")
const goodUses = section("Good uses")
const goodUseEntries = goodUses.split("\n").filter((line) => line.startsWith("- "))

function goodUse(label: string): string {
  const entry = goodUseEntries.find((line) => line.startsWith(`- **${label}.** `))
  if (entry === undefined) throw new Error(`README.md has no "${label}" good use`)
  return entry
}

describe("README introduction", () => {
  it("goes from the shopping-cart story to the Cloudflare paragraph", () => {
    const paragraphs = readme.slice(0, readme.indexOf("\n## Contents\n")).split("\n\n")
    const cartStory = paragraphs.findIndex((paragraph) =>
      paragraph.startsWith("With Solid Objects, one actor in one file owns each shopping cart"),
    )

    expect(cartStory).toBeGreaterThan(-1)
    expect(paragraphs[cartStory + 1]).toMatch(/^Deploying on Cloudflare\?/)
  })

  it("does not list the old catalog of uses", () => {
    for (const fragment of removedCatalog) expect(readme).not.toContain(fragment)
  })
})

describe("README good uses", () => {
  it("has exactly three entries: concurrency, crash recovery, and fencing", () => {
    const lines = goodUses
      .split("\n")
      .filter((line) => line.trim() !== "" && !line.startsWith("## "))

    expect(lines).toEqual(goodUseEntries)
    expect(goodUseEntries.map((entry) => entry.match(/^- \*\*([^*]+)\.\*\* /)?.[1])).toEqual([
      "Concurrency",
      "Crash recovery",
      "Fencing",
    ])
  })

  it("links the concurrency entry to the race-conditions guide and its two-process test", () => {
    const entry = goodUse("Concurrency")

    expect(entry).toContain("](docs/guides/race-conditions.md)")
    expect(entry).toContain("`test/guide-race-conditions.test.ts`")
    expect(raceConditionsTest).toContain(
      'it("keeps the seat count when two processes hold seats at the same time"',
    )
    expect(workflowJob("floor")).toContain("- run: pnpm run test\n")
  })

  it("links the crash-recovery entry to proveCrashRecovery in the recovery demo", () => {
    const entry = goodUse("Crash recovery")

    expect(entry).toContain("`proveCrashRecovery`")
    expect(entry).toContain("](examples/failure-recovery/demo.ts)")
    expect(entry).toContain("`pnpm run test:recovery`")
    expect(recoveryDemo).toContain("await proveCrashRecovery()")
    expect(recoveryDemo).toContain('kill("SIGKILL")')
  })

  it("links the fencing entry to proveFencing and names the worker API of the demo", () => {
    const entry = goodUse("Fencing")

    expect(entry).toContain("`proveFencing`")
    expect(entry).toContain("](examples/failure-recovery/demo.ts)")
    expect(entry).toContain("`pnpm run test:recovery`")
    expect(entry).toContain("uses `runtime.worker()`, not `runtime.run(signal)`")
    expect(entry).not.toMatch(/two `?runtime\.run/i)
    expect(recoveryDemo).toContain("await proveFencing()")
    expect(recoveryDemo).toContain('"solid_objects.activation.lost"')
    expect(recoveryWorker).toContain("runtime.worker()")
    expect(recoveryWorker).not.toContain("runtime.run(")
  })

  it("names a recovery demo that the quality and floor CI jobs run", () => {
    expect(packageDefinition.scripts["test:recovery"]).toContain(
      "node examples/failure-recovery/demo.ts",
    )
    expect(workflowJob("quality")).toContain("- run: pnpm run test:recovery\n")
    expect(workflowJob("floor")).toContain("- run: pnpm run test:recovery\n")
  })

  it("names no competitor and has no fit-check copy", () => {
    expect(goodUses).not.toMatch(competitorNames)
    expect(goodUses).not.toMatch(fitCheckCopy)
    expect(goodUses).not.toMatch(/fit anything|when not to use/i)
  })
})

describe("README installation", () => {
  it("starts from an empty directory and installs one released version", () => {
    const commands = codeBlocks(installation, "bash").join("").trim().split("\n")
    const pinnedVersion = commands.at(-1)?.match(/^npm install solid-objects@(\d+\.\d+\.\d+)$/)?.[1]

    expect(commands.slice(0, -1)).toEqual([
      "mkdir ticket-demo && cd ticket-demo",
      "npm init -y",
      "npm pkg set type=module",
    ])
    expect(pinnedVersion).toBeDefined()
    expect(changelog).toContain(`\n## ${pinnedVersion} - `)
  })

  it("states the prerequisites that the package declares", () => {
    const minimumNode = packageDefinition.engines.node.match(/^>=(\d+\.\d+)\.0$/)?.[1]
    const text = prose(installation)

    expect(minimumNode).toBeDefined()
    expect(text).toContain(`ESM-only and requires Node.js ${minimumNode} or newer`)
    expect(text).toContain("TypeScript users need TypeScript 5.9 or newer")
    expect(text).toContain("Node's built-in SQLite driver. No extra database package is required.")
    expect(installation).toContain("(docs/agents.md)")
  })

  it("does not send the reader to the counter quickstart", () => {
    expect(installation).not.toContain("solid-objects quickstart")
    expect(installation).not.toMatch(/addition|counter/i)
  })
})

describe("README ticket hold walkthrough", () => {
  it("names the hold output for a fresh database and for a second run", () => {
    const text = prose(ticketHold)

    expect(text).toContain("On the first run, with a new or empty `tickets.sqlite3`")
    expect(text).toContain(
      `Exactly one of them is \`${winningHold}\`; the other is \`${losingHold}\``,
    )
    expect(text).toContain("Either buyer may get the hold.")
    expect(text).toContain(
      `A second run of hold on the same database, before the reminder runs, prints \`${losingHold}\` for both buyers`,
    )
  })

  it("tells the reader to stop the worker before deleting the database", () => {
    expect(prose(ticketHold)).toContain(
      "To start over, stop the worker, delete `tickets.sqlite3`, and start the worker again.",
    )
  })

  it("says that only the reminder needs the worker, which can also run the hold", () => {
    const text = prose(ticketHold)

    expect(text).toContain(
      "The hold runs in the caller when no worker runs, so the hold does not need the worker. Only the reminder needs the worker. A running worker can also run the hold, and the caller still prints the result.",
    )
    expect(text).not.toContain("the worker only runs the reminder")
  })

  it("says that a restarted worker runs the reminder and frees the seat", () => {
    const text = prose(ticketHold)

    expect(text).toContain("Stop the worker process before the deadline and restart it afterwards")
    expect(text).toContain("the reminder is still in `tickets.sqlite3`")
    expect(text).toContain("After the reminder runs, available is `1` again.")
  })

  it("keeps the local-only authorization note", () => {
    expect(prose(ticketHold)).toContain(
      "The authorization callbacks above are for this local example only. Production policies must bind actor IDs and operations to the authenticated user or tenant.",
    )
  })

  it("has no fit-check copy in the first-run sections", () => {
    expect(installation).not.toMatch(fitCheckCopy)
    expect(ticketHold).not.toMatch(fitCheckCopy)
  })
})

describe("README database probe", () => {
  let directory: string

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "readme-database-probe-"))
  })

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  it("waits for a lock that another process holds instead of failing at once", async () => {
    const path = join(directory, "locked.sqlite3")
    const setup = new DatabaseSync(path)
    setup.exec("CREATE TABLE seats (id INTEGER)")
    setup.close()
    const locker = spawn(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--input-type=module",
        "--eval",
        `import { DatabaseSync } from "node:sqlite"
        const database = new DatabaseSync(process.argv[1])
        database.exec("BEGIN EXCLUSIVE")
        process.stdout.write("locked\\n")
        setTimeout(() => {
          database.exec("COMMIT")
          database.close()
        }, 500)`,
        path,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    )
    const exit = once(locker, "exit")
    await once(locker.stdout, "data")

    expect(
      readDatabase(path, (database) => count(database, "SELECT COUNT(*) AS count FROM seats")),
    ).toBe(0)
    expect((await exit)[0]).toBe(0)
  }, 15_000)
})

describe("README ticket-sale.mjs", () => {
  let directory: string
  const workers: ChildProcess[] = []
  const example = codeBlocks(ticketHold, "javascript")[0] ?? ""

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "readme-ticket-sale-"))
  })

  afterEach(async () => {
    for (const worker of workers.splice(0)) worker.kill("SIGKILL")
    await rm(directory, { recursive: true, force: true })
  })

  async function saveExample(source: string): Promise<void> {
    await writeFile(join(directory, "ticket-sale.mjs"), source)
  }

  async function hold(): Promise<string> {
    const { stdout } = await run(process.execPath, [...nodeArguments, "ticket-sale.mjs", "hold"], {
      cwd: directory,
    })
    return stdout
  }

  function startWorker(): ChildProcess {
    const worker = spawn(process.execPath, [...nodeArguments, "ticket-sale.mjs", "work"], {
      cwd: directory,
      stdio: ["ignore", "inherit", "inherit"],
    })
    workers.push(worker)
    return worker
  }

  function databasePath(): string {
    return join(directory, "tickets.sqlite3")
  }

  function pendingWork(): number {
    return readDatabase(databasePath(), (database) =>
      count(
        database,
        `SELECT
          (SELECT COUNT(*) FROM solid_objects_reminders WHERE status = 'scheduled') +
          (SELECT COUNT(*) FROM solid_objects_ready_messages) +
          (SELECT COUNT(*) FROM solid_objects_claimed_messages) AS count`,
      ),
    )
  }

  function scheduledReminderDeadline(): number {
    return readDatabase(databasePath(), (database) =>
      Number(
        database
          .prepare("SELECT run_at_ms FROM solid_objects_reminders WHERE status = 'scheduled'")
          .get()?.run_at_ms,
      ),
    )
  }

  function runningReminderSchedulers(): number {
    if (!existsSync(databasePath())) return 0
    return readDatabase(databasePath(), (database) => {
      const tables = count(
        database,
        "SELECT COUNT(*) AS count FROM sqlite_master WHERE name = 'solid_objects_processes'",
      )
      if (tables === 0) return 0
      return count(
        database,
        "SELECT COUNT(*) AS count FROM solid_objects_processes WHERE kind = 'reminder_scheduler' AND shutdown_state = 'running'",
      )
    })
  }

  async function waitFor(condition: () => boolean, timeoutMilliseconds: number): Promise<void> {
    const deadline = Date.now() + timeoutMilliseconds
    while (!condition()) {
      if (Date.now() > deadline) throw new Error("the condition did not hold in time")
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  function stopWorker(worker: ChildProcess): Promise<number | null> {
    const exit = new Promise<number | null>((resolve) => worker.once("exit", resolve))
    worker.kill("SIGTERM")
    return exit
  }

  function sleepUntil(time: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, time - Date.now())))
  }

  it("prints one winning and one losing hold, then two losing holds on the same database", async () => {
    await saveExample(example)

    const firstRun = await hold()
    expect(occurrences(firstRun, winningHold)).toBe(1)
    expect(occurrences(firstRun, losingHold)).toBe(1)

    const secondRun = await hold()
    expect(occurrences(secondRun, winningHold)).toBe(0)
    expect(occurrences(secondRun, losingHold)).toBe(2)
  }, 30_000)

  it("starts over when the worker stops, the database is deleted, and the worker starts again", async () => {
    await saveExample(example)

    const firstWorker = startWorker()
    await waitFor(() => runningReminderSchedulers() === 1, 15_000)
    expect(occurrences(await hold(), winningHold)).toBe(1)
    expect(await stopWorker(firstWorker)).toBe(0)

    await rm(databasePath())

    const secondWorker = startWorker()
    await waitFor(() => runningReminderSchedulers() === 1, 15_000)
    const freshRun = await hold()
    expect(occurrences(freshRun, winningHold)).toBe(1)
    expect(occurrences(freshRun, losingHold)).toBe(1)
    expect(await stopWorker(secondWorker)).toBe(0)
  }, 60_000)

  it("runs the reminder when a worker stops before the deadline and restarts after it", async () => {
    expect(example).toContain(tenMinuteHold)
    await saveExample(example.replace(tenMinuteHold, "const HOLD_MILLISECONDS = 3_000"))

    const firstWorker = startWorker()
    await waitFor(() => runningReminderSchedulers() === 1, 15_000)
    expect(occurrences(await hold(), winningHold)).toBe(1)
    const deadline = scheduledReminderDeadline()
    expect(await stopWorker(firstWorker)).toBe(0)
    expect(Date.now()).toBeLessThan(deadline)
    expect(runningReminderSchedulers()).toBe(0)
    expect(pendingWork()).toBe(1)

    await sleepUntil(deadline + 200)
    expect(occurrences(await hold(), winningHold)).toBe(0)

    const secondWorker = startWorker()
    await waitFor(() => pendingWork() === 0, 15_000)
    expect(await stopWorker(secondWorker)).toBe(0)

    expect(occurrences(await hold(), winningHold)).toBe(1)
  }, 60_000)
})
