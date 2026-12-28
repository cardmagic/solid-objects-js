import { appendFile, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

const agentsFileName = "AGENTS.md"
const configurationFileName = "solid-objects.config.js"
const agentGuidePath = "node_modules/solid-objects/docs/agents.md"
const skillPath = "node_modules/solid-objects/skills/solid-objects/SKILL.md"

const pointerSection =
  "## Solid Objects\n\n" +
  "The maintained guidance for coding agents is in the installed package:\n" +
  `\`${agentGuidePath}\` is the agent guide, and\n` +
  `\`${skillPath}\` is the packaged skill.\n`

const starterConfiguration = `import { configure } from "solid-objects"
import { sqlite } from "solid-objects/database/sqlite"

// Authorization denies by default. Before calling an actor, set authorizeMessage,
// authorizeQuery, and the other authorization callbacks (authorizeDestroy,
// authorizeAdministration, authorizeSubscription). Call runtime.register(...) for
// each actor class the CLI should know.
const runtime = configure({ database: sqlite({ path: "solid-objects.sqlite3" }) })

export default runtime
`

export async function initializeAgentsFile(directory: string): Promise<string> {
  const agentsResult = await initializeAgents(directory)
  const configurationResult = await initializeConfigurationFile(directory)
  return `${agentsResult}${configurationResult}`
}

async function initializeAgents(directory: string): Promise<string> {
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

async function initializeConfigurationFile(directory: string): Promise<string> {
  const path = join(directory, configurationFileName)
  try {
    await writeFile(path, starterConfiguration, { flag: "wx" })
  } catch (error) {
    if (isExistingFile(error)) return `${configurationFileName} already exists; left unchanged.\n`
    throw error
  }
  return `Created ${configurationFileName} with a starter SQLite runtime.\n`
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}

function isExistingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EEXIST"
}
