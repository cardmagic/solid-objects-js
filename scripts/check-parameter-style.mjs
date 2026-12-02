import fs from "node:fs"
import path from "node:path"
import process from "node:process"
import { isConstructorDeclaration, isSignatureDeclaration } from "typescript/unstable/ast"
import { withTypeScriptSources } from "./typescript-source.mjs"

const sourceDirectory = path.resolve("src")

withTypeScriptSources(({ getSourceFile }) => {
  const violations = sourceFiles(sourceDirectory).flatMap((filePath) =>
    findViolations(filePath, getSourceFile(filePath)),
  )

  if (violations.length > 0) {
    process.stderr.write(`${violations.join("\n")}\n`)
    process.exitCode = 1
  }
})

function sourceFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name)
    if (entry.isDirectory()) return sourceFiles(entryPath)
    return entry.name.endsWith(".ts") ? [entryPath] : []
  })
}

function findViolations(filePath, source) {
  const violations = []

  function visit(node) {
    if (
      isSignatureDeclaration(node) &&
      node.parameters.filter((parameter) => parameter.name.getText(source) !== "this").length > 2
    ) {
      const position = source.getLineAndCharacterOfPosition(node.getStart(source))
      const name =
        node.name?.getText(source) ?? (isConstructorDeclaration(node) ? "constructor" : "anonymous")
      violations.push(
        `${path.relative(process.cwd(), filePath)}:${position.line + 1} ${name} has ${node.parameters.length} positional parameters; use an options object`,
      )
    }
    node.forEachChild(visit)
  }

  visit(source)
  return violations
}
