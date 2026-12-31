import { execFileSync, spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"
import { nodeTypeScriptExecArgv } from "./support/node-typescript-exec-argv.js"

interface FencingProof {
  directory: string
  firstProcess: { pid: number; lostActivations: number; completedMessages: number }
  secondProcess: { pid: number; completedMessages: number }
  state: { entries: string[]; writer: number }
  messages: Array<{ entry: string; status: string; attempts: number }>
}

const demoPath = fileURLToPath(new URL("../examples/fencing/demo.ts", import.meta.url))
const processPath = fileURLToPath(new URL("../examples/fencing/process.ts", import.meta.url))
const correctnessPath = fileURLToPath(new URL("../docs/correctness.md", import.meta.url))

const demoArguments = [...nodeTypeScriptExecArgv(), demoPath]

function runDemo(): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, demoArguments, {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 150_000,
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => {
      stdout += chunk
    })
    child.stderr.on("data", (chunk) => {
      stderr += chunk
    })
    child.once("error", reject)
    child.once("close", (code) => resolve({ code, stdout, stderr }))
  })
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

it("rejects the late commit of a paused runtime.run() process", { timeout: 180_000 }, async () => {
  const { code, stdout, stderr } = await runDemo()

  expect(code, stderr).toBe(0)
  const proof = JSON.parse(stdout) as FencingProof
  expect(proof.firstProcess.lostActivations).toBe(1)
  expect(proof.firstProcess.completedMessages).toBe(0)
  expect(proof.secondProcess.completedMessages).toBe(2)
  expect(proof.state).toEqual({ entries: ["first", "second"], writer: proof.secondProcess.pid })
  expect(proof.messages).toEqual([
    { entry: "first", status: "completed", attempts: 2 },
    { entry: "second", status: "completed", attempts: 1 },
  ])
  expect(existsSync(proof.directory)).toBe(false)
  expect(processIsAlive(proof.firstProcess.pid)).toBe(false)
  expect(processIsAlive(proof.secondProcess.pid)).toBe(false)
})

function processesUsing(path: string): string[] {
  return execFileSync("ps", ["-ax", "-ww", "-o", "command="], { encoding: "utf8" })
    .split("\n")
    .filter((command) => command.includes(path))
}

async function waitUntil(condition: () => boolean, failure: string): Promise<void> {
  const deadline = Date.now() + 40_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(failure)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

it(
  "removes its processes and directory when it receives SIGTERM",
  { timeout: 120_000 },
  async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), "fencing-recipe-signal-"))
    const child = spawn(process.execPath, demoArguments, {
      stdio: ["ignore", "ignore", "ignore"],
      env: { ...process.env, TMPDIR: temporaryRoot },
    })
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()))
    try {
      await waitUntil(
        () => processesUsing(temporaryRoot).length > 0,
        "the demo did not start a recipe process",
      )

      child.kill("SIGTERM")
      await closed
      await waitUntil(
        () => processesUsing(temporaryRoot).length === 0,
        "a recipe process outlived the demo",
      )

      expect(await readdir(temporaryRoot)).toEqual([])
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM")
      await closed
      await rm(temporaryRoot, { recursive: true, force: true })
    }
  },
)

it("documents the recipe on the correctness page with the process script", async () => {
  const documentation = await readFile(correctnessPath, "utf8")
  const processSource = await readFile(processPath, "utf8")
  const heading = "## Prove fencing with two processes"
  expect(documentation).toContain(heading)
  const sectionStart = documentation.indexOf(heading)
  const sectionEnd = documentation.indexOf("\n## ", sectionStart + heading.length)
  const section = documentation.slice(sectionStart, sectionEnd)

  expect(section).toContain(`\`\`\`typescript\n${processSource}\`\`\``)
  expect(section).toContain("pnpm run test:fencing")
  for (const setting of [
    "leaseDurationMilliseconds",
    "leaseRenewalIntervalMilliseconds",
    "processHeartbeatIntervalMilliseconds",
    "processAliveThresholdMilliseconds",
    "timeoutMilliseconds",
    "lockRetryAttempts",
    "singleOwner: false",
    "SingleOwnerConflict",
    "PostgreSQL",
    "MySQL",
  ]) {
    expect(section).toContain(setting)
  }
  const prose = section.replace(/\s+/g, " ")
  expect(prose).toContain("stops after 30 seconds")
  expect(prose).toContain("stops after 120 seconds")
})
