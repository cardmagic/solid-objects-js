import path from "node:path"
import assert from "node:assert/strict"
import {
  isExportDeclaration,
  isImportDeclaration,
  isStringLiteral,
  SyntaxKind,
} from "typescript/unstable/ast"
import { withTypeScriptSources } from "./typescript-source.mjs"

const visited = new Set()
const forbidden = new Set(["pg", "mysql2", "redis", "ws"])

withTypeScriptSources(({ getSourceFile }) => {
  visit(path.resolve("src/cloudflare/index.ts"))

  function visit(file) {
    if (visited.has(file)) return
    visited.add(file)
    const source = getSourceFile(file)
    for (const statement of source.statements) {
      if (!isImportDeclaration(statement) && !isExportDeclaration(statement)) continue
      if (
        isImportDeclaration(statement) &&
        statement.importClause?.phaseModifier === SyntaxKind.TypeKeyword
      )
        continue
      if (isExportDeclaration(statement) && statement.isTypeOnly) continue
      const specifier = statement.moduleSpecifier
      if (!specifier || !isStringLiteral(specifier)) continue
      const name = specifier.text
      assert(
        !forbidden.has(name) && (!name.startsWith("node:") || name === "node:async_hooks"),
        `${file} imports unsupported Cloudflare dependency ${name}`,
      )
      if (name.startsWith("."))
        visit(path.resolve(path.dirname(file), name.replace(/\.js$/, ".ts")))
    }
  }
})
