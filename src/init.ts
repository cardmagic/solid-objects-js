import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

const agentsFileName = "AGENTS.md"
const agentGuidePath = "node_modules/solid-objects/docs/agents.md"
const skillPath = "node_modules/solid-objects/skills/solid-objects/SKILL.md"

const pointerSection =
  "## Solid Objects\n\n" +
  "The maintained guidance for coding agents is in the installed package:\n" +
  `\`${agentGuidePath}\` is the agent guide, and\n` +
  `\`${skillPath}\` is the packaged skill.\n`

export async function initializeAgentsFile(directory: string): Promise<string> {
  const path = join(directory, agentsFileName)
  let existing: Buffer | undefined
  try {
    existing = await readFile(path)
  } catch (error) {
    if (!isMissingFile(error)) throw error
  }
  if (existing === undefined) {
    await writeFile(path, `# ${agentsFileName}\n\n${pointerSection}`)
    return `Created ${agentsFileName} with the Solid Objects pointer section.\n`
  }
  if (existing.includes(Buffer.from(agentGuidePath))) {
    return `${agentsFileName} already contains the Solid Objects pointer section; nothing changed.\n`
  }
  await writeFile(
    path,
    Buffer.concat([existing, Buffer.from(separatorFor(existing)), Buffer.from(pointerSection)]),
  )
  return `Appended the Solid Objects pointer section to ${agentsFileName}.\n`
}

function separatorFor(content: Buffer): string {
  if (content.length === 0) return ""
  const text = content.toString("utf8")
  if (text.endsWith("\n\n")) return ""
  if (text.endsWith("\n")) return "\n"
  return "\n\n"
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}
