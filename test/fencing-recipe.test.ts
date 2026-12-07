import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"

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
const sourceHooks = fileURLToPath(new URL("./support/register-source-hooks.mjs", import.meta.url))

function runDemo(): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--experimental-transform-types",
        "--disable-warning=ExperimentalWarning",
        "--import",
        sourceHooks,
        demoPath,
      ],
      { stdio: ["ignore", "pipe", "pipe"], timeout: 55_000 },
    )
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

it("rejects the late commit of a paused runtime.run() process", { timeout: 60_000 }, async () => {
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

it("documents the recipe on the correctness page with the process script", async () => {
  const documentation = await readFile(correctnessPath, "utf8")
  const processSource = await readFile(processPath, "utf8")
  const section = documentation.slice(documentation.indexOf("## Prove fencing with two processes"))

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
})
