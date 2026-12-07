import assert from "node:assert/strict"
import { execFileSync, fork, type ChildProcess } from "node:child_process"
import { rmSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { createRuntime } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"
import { FencedLedger } from "./ledger.ts"

interface RuntimeEvent {
  name: string
  attributes: { messageId?: string; attempt?: number }
}

interface RecipeProcess {
  child: ChildProcess
  events: RuntimeEvent[]
  exited: Promise<void>
  output(): string
}

const EVENT_TIMEOUT_MILLISECONDS = 10_000
const RUN_TIMEOUT_MILLISECONDS = 40_000
const SQLITE_BUSY = 5

const directory = await mkdtemp(join(tmpdir(), "solid-objects-fencing-"))
const databasePath = join(directory, "fencing.sqlite3")
const gatePath = join(directory, "open-first-attempt")
const processes: RecipeProcess[] = []
const runtime = createRuntime({
  database: sqlite({ path: databasePath }),
  authorizeMessage: () => true,
  authorizeQuery: () => true,
})
process.once("SIGTERM", () => abandon("the fencing recipe received SIGTERM"))
process.once("SIGINT", () => abandon("the fencing recipe received SIGINT"))
setTimeout(
  () => abandon(`the fencing recipe did not finish within ${RUN_TIMEOUT_MILLISECONDS} ms`),
  RUN_TIMEOUT_MILLISECONDS,
).unref()

try {
  runtime.register(FencedLedger)
  await runtime.install()
  const ledger = runtime.ref(FencedLedger, "ledger")
  const first = await ledger.send.record({ entry: "first", gate: gatePath })
  const second = await ledger.send.record({ entry: "second" })

  const firstProcess = startProcess()
  await waitForEvent({
    recipeProcess: firstProcess,
    matches: eventFor({ name: "solid_objects.message.started", messageId: first.id }),
    failure: "the first process did not start the first message",
  })
  await pauseOutsideWriteLock(firstProcess)

  const secondProcess = startProcess()
  await waitForEvent({
    recipeProcess: secondProcess,
    matches: eventFor({ name: "solid_objects.message.completed", messageId: second.id }),
    failure: "the second process did not take over and complete both messages",
  })

  await writeFile(gatePath, "")
  firstProcess.child.kill("SIGCONT")
  await waitForEvent({
    recipeProcess: firstProcess,
    matches: eventFor({ name: "solid_objects.activation.lost", messageId: first.id }),
    failure: "the first process did not report solid_objects.activation.lost",
  })
  await Promise.all([stopProcess(firstProcess), stopProcess(secondProcess)])

  const snapshot = await ledger.snapshot()
  const firstOutcome = await first.outcome()
  const secondOutcome = await second.outcome()
  const proof = {
    directory,
    firstProcess: {
      pid: firstProcess.child.pid,
      lostActivations: firstProcess.events.filter(
        eventFor({ name: "solid_objects.activation.lost", messageId: first.id }),
      ).length,
      completedMessages: firstProcess.events.filter(completion).length,
    },
    secondProcess: {
      pid: secondProcess.child.pid,
      completedMessages: secondProcess.events.filter(completion).length,
    },
    state: { entries: snapshot.entries, writer: snapshot.writer },
    messages: [
      { entry: "first", status: firstOutcome.status, attempts: firstOutcome.attempts },
      { entry: "second", status: secondOutcome.status, attempts: secondOutcome.attempts },
    ],
  }
  assert.equal(proof.firstProcess.lostActivations, 1)
  assert.equal(proof.firstProcess.completedMessages, 0)
  assert.equal(proof.secondProcess.completedMessages, 2)
  assert.deepEqual(proof.state, { entries: ["first", "second"], writer: secondProcess.child.pid })
  assert.deepEqual(proof.messages, [
    { entry: "first", status: "completed", attempts: 2 },
    { entry: "second", status: "completed", attempts: 1 },
  ])
  process.stdout.write(`${JSON.stringify(proof, null, 2)}\n`)
} finally {
  await Promise.all(processes.map(stopProcess))
  await runtime.close()
  await rm(directory, { recursive: true, force: true })
}

function startProcess(): RecipeProcess {
  const child = fork(fileURLToPath(new URL("./process.ts", import.meta.url)), [databasePath], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  })
  const events: RuntimeEvent[] = []
  let stderr = ""
  child.stderr?.on("data", (chunk) => {
    stderr += chunk
  })
  child.on("message", (event: RuntimeEvent) => {
    events.push(event)
  })
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve())
  })
  const recipeProcess = { child, events, exited, output: () => stderr }
  processes.push(recipeProcess)
  return recipeProcess
}

function eventFor(expected: { name: string; messageId: string }): (event: RuntimeEvent) => boolean {
  return (event) =>
    event.name === expected.name && event.attributes.messageId === expected.messageId
}

function completion(event: RuntimeEvent): boolean {
  return event.name === "solid_objects.message.completed"
}

function waitForEvent(options: {
  recipeProcess: RecipeProcess
  matches: (event: RuntimeEvent) => boolean
  failure: string
}): Promise<void> {
  const { recipeProcess, matches, failure } = options
  if (recipeProcess.events.some(matches)) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const fail = (reason: string) => {
      cleanup()
      reject(new Error(`${failure} ${reason}\n${recipeProcess.output()}`))
    }
    const timer = setTimeout(
      () => fail(`within ${EVENT_TIMEOUT_MILLISECONDS} ms`),
      EVENT_TIMEOUT_MILLISECONDS,
    )
    const exit = () => fail("before it exited")
    const listener = (event: RuntimeEvent) => {
      if (!matches(event)) return
      cleanup()
      resolve()
    }
    const cleanup = () => {
      clearTimeout(timer)
      recipeProcess.child.off("message", listener)
      recipeProcess.child.off("exit", exit)
    }
    recipeProcess.child.on("message", listener)
    recipeProcess.child.once("exit", exit)
  })
}

async function pauseOutsideWriteLock(recipeProcess: RecipeProcess): Promise<void> {
  for (let attempt = 1; attempt <= 50; attempt += 1) {
    recipeProcess.child.kill("SIGSTOP")
    await waitUntilStopped(recipeProcess.child)
    if (writeLockIsFree()) return
    recipeProcess.child.kill("SIGCONT")
    await delay(20)
  }
  throw new Error("the first process held the SQLite write lock at every pause")
}

async function waitUntilStopped(child: ChildProcess): Promise<void> {
  const deadline = Date.now() + EVENT_TIMEOUT_MILLISECONDS
  while (processState(child) !== "T") {
    if (Date.now() > deadline) throw new Error("the first process did not stop after SIGSTOP")
    await delay(5)
  }
}

function processState(child: ChildProcess): string {
  return execFileSync("ps", ["-o", "stat=", "-p", String(child.pid)], { encoding: "utf8" })
    .trim()
    .charAt(0)
}

function writeLockIsFree(): boolean {
  const database = new DatabaseSync(databasePath, { timeout: 0 })
  try {
    database.exec("BEGIN IMMEDIATE")
    database.exec("ROLLBACK")
    return true
  } catch (error) {
    if (sqliteErrorCode(error) === SQLITE_BUSY) return false
    throw error
  } finally {
    database.close()
  }
}

function sqliteErrorCode(error: unknown): unknown {
  if (typeof error !== "object" || error === null) return undefined
  return "errcode" in error ? error.errcode : undefined
}

function abandon(reason: string): never {
  for (const { child } of processes.filter(isRunning)) {
    child.kill("SIGCONT")
    child.kill("SIGKILL")
  }
  rmSync(directory, { recursive: true, force: true, maxRetries: 5 })
  process.stderr.write(`${reason}\n`)
  process.exit(1)
}

function isRunning({ child }: RecipeProcess): boolean {
  return child.exitCode === null && child.signalCode === null
}

async function stopProcess(recipeProcess: RecipeProcess): Promise<void> {
  const { child, exited } = recipeProcess
  if (!isRunning(recipeProcess)) return
  child.kill("SIGCONT")
  child.kill("SIGTERM")
  const timer = setTimeout(() => child.kill("SIGKILL"), EVENT_TIMEOUT_MILLISECONDS)
  await exited
  clearTimeout(timer)
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds))
}
