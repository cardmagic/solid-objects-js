import { readdir, readFile, stat } from "node:fs/promises"
import { dirname, resolve } from "node:path"

const repositoryRoot = resolve(import.meta.dirname, "..")
const documentationPaths = [
  "README.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  ...(await readdir(resolve(repositoryRoot, "docs")))
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => `docs/${name}`),
  ...(await readdir(resolve(repositoryRoot, "docs/guides")))
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => `docs/guides/${name}`),
  ...(await readdir(resolve(repositoryRoot, "docs/compare")))
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => `docs/compare/${name}`),
]
const comparisonPages = [
  "docs/compare/restate.md",
  "docs/compare/dbos.md",
  "docs/compare/rivetkit.md",
  "docs/compare/graphile-worker.md",
  "docs/compare/ai-agents.md",
]

for (const documentationPath of documentationPaths) {
  const source = await readFile(resolve(repositoryRoot, documentationPath), "utf8")
  const prose = source.replace(/^```[^\n]*\n[\s\S]*?^```$/gm, "")
  for (const match of prose.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const link = match[1]
    if (!link || /^(?:https?:|mailto:)/.test(link)) continue
    const [encodedTarget = "", encodedAnchor] = link.split("#", 2)
    const target = decodeURIComponent(encodedTarget)
    const anchor = encodedAnchor ? decodeURIComponent(encodedAnchor) : undefined
    const targetPath = target
      ? resolve(repositoryRoot, dirname(documentationPath), target)
      : resolve(repositoryRoot, documentationPath)
    await stat(targetPath).catch(() => {
      throw new Error(`${documentationPath} links to missing ${link}`)
    })
    if (!anchor) continue
    if (target && !target.toLowerCase().endsWith(".md")) continue
    const targetSource = target ? await readFile(targetPath, "utf8") : source
    if (!headingAnchors(targetSource).has(anchor)) {
      throw new Error(`${documentationPath} links to missing heading ${link}`)
    }
  }
}

const embeddedExamples = [
  {
    documentation: "docs/authorization.md",
    example: "examples/authorization/tenant-billing.ts",
    language: "typescript",
  },
  {
    documentation: "docs/hono.md",
    example: "examples/hono/account-app.ts",
    language: "typescript",
  },
  {
    documentation: "docs/virtual-actors.md",
    example: "examples/ticket-sale.ts",
    language: "typescript",
  },
  {
    documentation: "docs/agents.md",
    example: "examples/actor-messages.ts",
    language: "typescript",
  },
  {
    documentation: "docs/agents.md",
    example: "examples/browser/draft-worker.js",
    language: "javascript",
  },
  {
    documentation: "docs/agents.md",
    example: "examples/browser/page.js",
    language: "javascript",
  },
  {
    documentation: "docs/correctness.md",
    example: "examples/fencing/process.ts",
    language: "typescript",
  },
  {
    documentation: "docs/correctness.md",
    example: "examples/fencing/ledger.ts",
    language: "typescript",
  },
  {
    documentation: "docs/guides/race-conditions.md",
    example: "examples/guides/race-conditions/seat-inventory.ts",
    language: "typescript",
  },
  {
    documentation: "docs/guides/race-conditions.md",
    example: "examples/guides/race-conditions/lost-update.ts",
    language: "typescript",
  },
  {
    documentation: "docs/guides/race-conditions.md",
    example: "examples/guides/race-conditions/atomic-hold.ts",
    language: "typescript",
  },
  {
    documentation: "docs/guides/race-conditions.md",
    example: "examples/guides/race-conditions/event-seats.ts",
    language: "typescript",
  },
  {
    documentation: "docs/guides/race-conditions.md",
    example: "examples/guides/race-conditions/event-runtime.ts",
    language: "typescript",
  },
  {
    documentation: "docs/guides/persistent-rooms.md",
    example: "examples/guides/persistent-rooms/memory-room.ts",
    language: "typescript",
  },
  {
    documentation: "docs/guides/persistent-rooms.md",
    example: "examples/guides/persistent-rooms/sql-room.ts",
    language: "typescript",
  },
  {
    documentation: "docs/guides/persistent-rooms.md",
    example: "examples/guides/persistent-rooms/turn-room.ts",
    language: "typescript",
  },
  {
    documentation: "docs/guides/persistent-rooms.md",
    example: "examples/guides/persistent-rooms/room-runtime.ts",
    language: "typescript",
  },
  {
    documentation: "docs/guides/persistent-rooms.md",
    example: "examples/guides/persistent-rooms/reconnect.ts",
    language: "typescript",
  },
  {
    documentation: "docs/guides/offline-first.md",
    example: "examples/guides/offline-first/memory-outbox.js",
    language: "javascript",
  },
  {
    documentation: "docs/guides/offline-first.md",
    example: "examples/guides/offline-first/inspection-worker.js",
    language: "javascript",
  },
  {
    documentation: "docs/guides/offline-first.md",
    example: "examples/guides/offline-first/page.js",
    language: "javascript",
  },
  {
    documentation: "docs/guides/offline-first.md",
    example: "examples/guides/offline-first/server-inspection.ts",
    language: "typescript",
  },
  {
    documentation: "docs/guides/offline-first.md",
    example: "examples/guides/offline-first/sync-route.ts",
    language: "typescript",
  },
  {
    documentation: "docs/guides/inbox-redispatch.md",
    example: "examples/guides/inbox-redispatch/account.ts",
    language: "typescript",
  },
  {
    documentation: "docs/guides/inbox-redispatch.md",
    example: "examples/guides/inbox-redispatch/inbox.ts",
    language: "typescript",
  },
  {
    documentation: "docs/guides/inbox-redispatch.md",
    example: "examples/guides/inbox-redispatch/inbox-runtime.ts",
    language: "typescript",
  },
  {
    documentation: "docs/guides/inbox-redispatch.md",
    example: "examples/guides/inbox-redispatch/redispatch.ts",
    language: "typescript",
  },
  {
    documentation: "docs/guides/transactional-outbox.md",
    example: "examples/guides/transactional-outbox/shipping-provider.ts",
    language: "typescript",
  },
  {
    documentation: "docs/guides/transactional-outbox.md",
    example: "examples/guides/transactional-outbox/plain-order.ts",
    language: "typescript",
  },
  {
    documentation: "docs/guides/transactional-outbox.md",
    example: "examples/guides/transactional-outbox/outbox.ts",
    language: "typescript",
  },
  {
    documentation: "docs/guides/transactional-outbox.md",
    example: "examples/guides/transactional-outbox/order.ts",
    language: "typescript",
  },
  {
    documentation: "docs/guides/transactional-outbox.md",
    example: "examples/guides/transactional-outbox/shop.ts",
    language: "typescript",
  },
  {
    documentation: "docs/guides/transactional-outbox.md",
    example: "examples/guides/transactional-outbox/order-runtime.ts",
    language: "typescript",
  },
  {
    documentation: "docs/compare/restate.md",
    example: "examples/compare/agent-session.ts",
    language: "typescript",
  },
  {
    documentation: "docs/compare/restate.md",
    example: "examples/compare/agent-runtime.ts",
    language: "typescript",
  },
  {
    documentation: "docs/compare/ai-agents.md",
    example: "examples/compare/agent-session.ts",
    language: "typescript",
  },
  {
    documentation: "docs/compare/ai-agents.md",
    example: "examples/compare/agent-runtime.ts",
    language: "typescript",
  },
  {
    documentation: "docs/compare/dbos.md",
    example: "examples/compare/shopping-cart.ts",
    language: "typescript",
  },
  {
    documentation: "docs/compare/dbos.md",
    example: "examples/compare/cart-runtime.ts",
    language: "typescript",
  },
  {
    documentation: "docs/compare/rivetkit.md",
    example: "examples/compare/chat-room.ts",
    language: "typescript",
  },
  {
    documentation: "docs/compare/graphile-worker.md",
    example: "examples/compare/chat-room.ts",
    language: "typescript",
  },
]
for (const { documentation, example, language } of embeddedExamples) {
  const documentationSource = await readFile(resolve(repositoryRoot, documentation), "utf8")
  const exampleSource = await readFile(resolve(repositoryRoot, example), "utf8")
  if (!documentationSource.includes(`\`\`\`${language}\n${exampleSource}\`\`\``)) {
    throw new Error(`${documentation} does not embed the current ${example}`)
  }
}

for (const documentationPath of documentationPaths.filter(
  (path) =>
    path.startsWith("docs/guides/") ||
    path.startsWith("docs/compare/") ||
    path === "docs/comparisons.md",
)) {
  const source = await readFile(resolve(repositoryRoot, documentationPath), "utf8")
  if (source.includes("\u2014")) throw new Error(`${documentationPath} contains an em dash`)
  if (source.includes("\u2013")) throw new Error(`${documentationPath} contains an en dash`)
}

const comparisonsIndex = await readFile(resolve(repositoryRoot, "docs/comparisons.md"), "utf8")
for (const comparisonPage of comparisonPages) {
  if (!comparisonsIndex.includes(`(${comparisonPage.replace("docs/", "")})`)) {
    throw new Error(`docs/comparisons.md does not link ${comparisonPage}`)
  }
}

const publicApi = await readFile(resolve(repositoryRoot, "docs/api.md"), "utf8")
const configurationReference = await readFile(
  resolve(repositoryRoot, "docs/configuration.md"),
  "utf8",
)
const entryPoints = [
  "src/index.ts",
  "src/cloudflare/index.ts",
  "src/database/sqlite.ts",
  "src/database/sqlite-wasm.ts",
  "src/database/shared-sqlite-wasm.ts",
  "src/database/postgresql.ts",
  "src/database/mysql.ts",
  "src/wake-up/redis.ts",
  "src/browser/index.ts",
  "src/browser/host.ts",
  "src/browser/tab-host.ts",
  "src/transmit.ts",
  "src/signals.ts",
  "src/web/index.ts",
]

const missingExports = []
for (const entryPoint of entryPoints) {
  const source = await readFile(resolve(repositoryRoot, entryPoint), "utf8")
  for (const name of exportedNames(source)) {
    if (!new RegExp(`\\b${name}\\b`).test(publicApi)) {
      missingExports.push(`${name} exported by ${entryPoint}`)
    }
  }
}
if (missingExports.length > 0) {
  throw new Error(`docs/api.md does not document:\n${missingExports.join("\n")}`)
}

const configurationSource = await readFile(resolve(repositoryRoot, "src/configuration.ts"), "utf8")
const configurationBody = configurationSource.match(
  /export interface SolidObjectsConfiguration \{([\s\S]*?)\n\}/,
)?.[1]
if (!configurationBody) throw new Error("SolidObjectsConfiguration could not be read")
const configurationOptions = [...configurationBody.matchAll(/^\s+(\w+)\??:/gm)].map(
  (match) => match[1],
)
for (const option of configurationOptions) {
  if (option && !new RegExp(`\\b${option}\\b`).test(configurationReference)) {
    throw new Error(`docs/configuration.md does not document ${option}`)
  }
}

function exportedNames(source) {
  const names = new Set()
  for (const match of source.matchAll(/export\s+(?:type\s+)?\{([^}]+)\}\s+from/g)) {
    for (const item of match[1].split(",")) {
      const name = item
        .trim()
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/)
        .at(-1)
      if (name) names.add(name)
    }
  }
  for (const match of source.matchAll(
    /export\s+(?:class|function|interface|type|const)\s+(\w+)/g,
  )) {
    const name = match[1]
    if (name) names.add(name)
  }
  return names
}

function headingAnchors(source) {
  return new Set(
    [...source.matchAll(/^#{1,6}\s+(.+)$/gm)].map((match) =>
      match[1]
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s-]/gu, "")
        .replace(/\s+/g, "-"),
    ),
  )
}
