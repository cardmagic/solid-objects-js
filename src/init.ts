import { appendFile, readFile, writeFile } from "node:fs/promises"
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
  await appendFile(path, appendedSection(existing))
  return `Appended the Solid Objects pointer section to ${agentsFileName}.\n`
}

function appendedSection(existing: Buffer): Buffer {
  if (existing.length === 0) return Buffer.from(pointerSection)
  const text = existing.toString("utf8")
  const lineEnding = text.includes("\r\n") ? "\r\n" : "\n"
  const section = lineEnding === "\n" ? pointerSection : pointerSection.replaceAll("\n", lineEnding)
  let separator = lineEnding + lineEnding
  if (text.endsWith(lineEnding + lineEnding)) separator = ""
  else if (text.endsWith("\n")) separator = lineEnding
  return Buffer.from(`${separator}${section}`)
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}
