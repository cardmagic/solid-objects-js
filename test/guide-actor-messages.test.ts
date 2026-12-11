import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { Account, AuditLog } from "../examples/actor-messages.js"
import { Actor, type ActorClass } from "../src/actor.js"
import { createRuntime, type SolidObjectsRuntime } from "../src/runtime.js"
import { sqlite } from "../src/database/sqlite.js"

const guide = await readFile(new URL("../docs/agents.md", import.meta.url), "utf8")
const example = await readFile(new URL("../examples/actor-messages.ts", import.meta.url), "utf8")

class AccountThatFailsAfterSending extends Account {
  override disable(argumentsValue: { auditLogId: string }): void {
    super.disable(argumentsValue)
    throw new Error("the source turn failed after sendTo")
  }
}

class AccountThatAwaitsTheAuditLog extends Actor {
  static override readonly actorType = "Account"

  async disable({ auditLogId }: { auditLogId: string }): Promise<void> {
    await AuditLog.ref(auditLogId).record({ entry: "direct call" })
  }
}

class AccountThatSendsWithoutStaging extends Actor {
  static override readonly actorType = "Account"

  async disable({ auditLogId }: { auditLogId: string }): Promise<void> {
    await AuditLog.ref(auditLogId).send.record({ entry: "send call" })
  }
}

let directory: string
const runtimes: SolidObjectsRuntime[] = []

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "guide-actor-messages-"))
})

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close()
  await rm(directory, { recursive: true, force: true })
})

async function startRuntime<SourceActor extends Actor>({
  sourceActor,
}: {
  sourceActor: ActorClass<SourceActor>
}): Promise<SolidObjectsRuntime> {
  const runtime = createRuntime({
    database: sqlite({ path: join(directory, "actors.sqlite3") }),
    authorizeMessage: () => true,
    authorizeQuery: () => true,
    maxAttempts: 1,
  })
  runtimes.push(runtime)
  runtime.register(sourceActor)
  runtime.register(AuditLog)
  await runtime.install()
  return runtime
}

function section(markdown: string, heading: string): string {
  const start = markdown.indexOf(`\n## ${heading}\n`)
  if (start === -1) throw new Error(`The page has no "${heading}" section`)
  const end = markdown.indexOf("\n## ", start + 1)
  return markdown.slice(start, end === -1 ? undefined : end)
}

function tableRow(markdown: string, text: string): string {
  const row = markdown.split("\n").find((line) => line.startsWith("|") && line.includes(text))
  if (row === undefined) throw new Error(`No table row contains ${text}`)
  return row
}

describe("one actor sends a message to another actor", () => {
  it("delivers the staged message to the target after the source turn commits", async () => {
    const runtime = await startRuntime({ sourceActor: Account })

    await runtime.ref(Account, "account-1").disable({ auditLogId: "audit" })

    await expect(runtime.ref(Account, "account-1").snapshot()).resolves.toMatchObject({
      disabled: true,
    })
    await expect(runtime.ref(AuditLog, "audit").snapshot()).resolves.toMatchObject({ entries: [] })

    await runtime.testing.drain({ roles: ["actors"] })

    await expect(runtime.ref(AuditLog, "audit").snapshot()).resolves.toMatchObject({
      entries: ["account-1 disabled"],
    })
  })

  it("does not deliver the staged message when the source turn fails", async () => {
    const runtime = await startRuntime({ sourceActor: AccountThatFailsAfterSending })
    const message = await runtime
      .ref(AccountThatFailsAfterSending, "account-2")
      .send.disable({ auditLogId: "audit" })

    await runtime.testing.drain({ roles: ["actors"] })

    await expect(message.status()).resolves.toBe("dead")
    await expect(message.result()).rejects.toMatchObject({
      name: "MessageFailed",
      details: { message: "the source turn failed after sendTo" },
    })
    await expect(
      runtime.ref(AccountThatFailsAfterSending, "account-2").snapshot(),
    ).resolves.toMatchObject({ disabled: false })
    await expect(runtime.ref(AuditLog, "audit").snapshot()).resolves.toMatchObject({ entries: [] })
  })

  it("fails a direct call from actor code to another actor with ActorCallCycle", async () => {
    const runtime = await startRuntime({ sourceActor: AccountThatAwaitsTheAuditLog })

    await expect(
      runtime.ref(AccountThatAwaitsTheAuditLog, "account-3").disable({ auditLogId: "audit" }),
    ).rejects.toMatchObject({
      name: "MessageFailed",
      details: {
        name: "ActorCallCycle",
        message: "actors cannot synchronously wait for another actor",
      },
    })
    await runtime.testing.drain({ roles: ["actors"] })
    await expect(runtime.ref(AuditLog, "audit").snapshot()).resolves.toMatchObject({ entries: [] })
  })

  it("fails send from actor code with ActorCallCycle and names sendTo", async () => {
    const runtime = await startRuntime({ sourceActor: AccountThatSendsWithoutStaging })

    await expect(
      runtime.ref(AccountThatSendsWithoutStaging, "account-4").disable({ auditLogId: "audit" }),
    ).rejects.toMatchObject({
      name: "MessageFailed",
      details: {
        name: "ActorCallCycle",
        message: "actors must use this.sendTo(reference) for transactional delivery",
      },
    })
    await runtime.testing.drain({ roles: ["actors"] })
    await expect(runtime.ref(AuditLog, "audit").snapshot()).resolves.toMatchObject({ entries: [] })
  })
})

describe("agent guide for messages between actors", () => {
  const defineActor = section(guide, "6. Define an actor")
  const troubleshooting = section(guide, "10. Troubleshooting")
  const embeddedExample = `\`\`\`typescript\n${example}\`\`\``

  it("embeds the sendTo example in step 6 before the mistakes table", () => {
    expect(defineActor).toContain(embeddedExample)
    expect(defineActor.indexOf(embeddedExample)).toBeLessThan(
      defineActor.indexOf("Avoid these mistakes:"),
    )
  })

  it("states only what the tests prove and links the ActorCallCycle reference", () => {
    const text = defineActor.replace(/\s+/g, " ")

    expect(text).toContain("`this.sendTo(Other.ref(id)).operation(...)`")
    expect(text).toContain("The runtime discards the staged message when the turn fails.")
    expect(text).toContain("There are no transactions across actor identities.")
    expect(defineActor).toContain("[Errors and recovery](errors-and-recovery.md)")
  })

  it("names ActorCallCycle and the sendTo form in the step 6 mistakes table", () => {
    const row = tableRow(defineActor, "ActorCallCycle")

    expect(row).toContain("`await Other.ref(id).operation()`")
    expect(row).toContain("`send`")
    expect(row).toContain("`this.sendTo(Other.ref(id)).operation()`")
  })

  it("names ActorCallCycle and the sendTo form in the step 10 troubleshooting table", () => {
    const row = tableRow(troubleshooting, "`ActorCallCycle`")

    expect(row.startsWith("| `ActorCallCycle`")).toBe(true)
    expect(row).toContain("`this.sendTo(Other.ref(id)).operation()`")
  })

  it("names UnknownActorType and the register fix from step 7 in the step 10 troubleshooting table", () => {
    const row = tableRow(troubleshooting, "`UnknownActorType`")

    expect(row.startsWith("| `UnknownActorType`")).toBe(true)
    expect(row).toContain("The process has not registered the actor class.")
    expect(row).toContain("`runtime.register(...)` before `runtime.run(signal)`")
  })

  it("uses no em dash or en dash", () => {
    expect(guide).not.toMatch(/[–—]/)
  })
})
