import fs from "node:fs"
import path from "node:path"

const moduleExtensions = [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"]

if (import.meta.main) {
  checkPackage()
}

function checkPackage() {
  const manifest = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8"))
  const binaries = Object.entries(manifest.bin ?? {})

  if (binaries.length === 0) {
    throw new Error("package.json declares no bin entry")
  }

  for (const [name, declared] of binaries) {
    const target = path.resolve(declared)
    if (!fs.existsSync(target)) {
      throw new Error(`bin ${name} points at ${declared}, which the build does not produce`)
    }
    if ((fs.statSync(target).mode & 0o111) === 0) {
      throw new Error(`${target} is not executable`)
    }
  }

  const violations = []
  if (fs.existsSync(path.resolve("dist/contracts"))) {
    violations.push(
      "dist/contracts must not ship: src/contracts is a development-only contract excluded from the package build",
    )
  }
  for (const { filePath, specifiers } of findZodImports(path.resolve("dist"))) {
    violations.push(
      `${path.relative(process.cwd(), filePath)} imports zod (${specifiers.join(", ")}); zod is a development dependency and must not be imported by published files`,
    )
  }
  if (violations.length > 0) {
    throw new Error(violations.join("\n"))
  }
}

/**
 * Find the JavaScript and declaration files under `directory` that import
 * `zod` or one of its subpaths. Only module specifiers count: comments and
 * ordinary strings that mention zod are ignored.
 */
export function findZodImports(directory) {
  if (!fs.existsSync(directory)) return []
  return moduleSourceFiles(directory)
    .map((filePath) => ({
      filePath,
      specifiers: zodModuleSpecifiers(fs.readFileSync(filePath, "utf8")),
    }))
    .filter(({ specifiers }) => specifiers.length > 0)
}

function moduleSourceFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name)
    if (entry.isDirectory()) return moduleSourceFiles(entryPath)
    return moduleExtensions.some((extension) => entry.name.endsWith(extension)) ? [entryPath] : []
  })
}

function zodModuleSpecifiers(source) {
  const tokens = tokensIn(source)
  const specifiers = []
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.kind !== "string") continue
    const previous = tokens[index - 1]
    const beforePrevious = tokens[index - 2]
    const isStaticImport =
      previous?.kind === "identifier" && (previous.value === "from" || previous.value === "import")
    const isImportCall =
      previous?.value === "(" &&
      beforePrevious?.kind === "identifier" &&
      (beforePrevious.value === "import" || beforePrevious.value === "require")
    if (!isStaticImport && !isImportCall) continue
    if (token.value === "zod" || token.value.startsWith("zod/")) {
      specifiers.push(token.value)
    }
  }
  return [...new Set(specifiers)]
}

function tokensIn(source) {
  const tokens = []
  let index = 0
  while (index < source.length) {
    const character = source[index]
    if (/\s/.test(character)) {
      index += 1
      continue
    }
    if (character === "/" && source[index + 1] === "/") {
      index = source.indexOf("\n", index)
      if (index === -1) break
      continue
    }
    if (character === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2)
      index = end === -1 ? source.length : end + 2
      continue
    }
    if (character === '"' || character === "'" || character === "`") {
      const quote = character
      let value = ""
      index += 1
      while (index < source.length && source[index] !== quote) {
        if (source[index] === "\\") {
          const escaped = source[index + 1]
          if (escaped !== undefined) value += escaped
          index += 2
          continue
        }
        value += source[index]
        index += 1
      }
      index += 1
      tokens.push({ kind: "string", value })
      continue
    }
    if (/[A-Za-z_$]/.test(character)) {
      let end = index + 1
      while (end < source.length && /[\w$]/.test(source[end])) end += 1
      tokens.push({ kind: "identifier", value: source.slice(index, end) })
      index = end
      continue
    }
    tokens.push({ kind: "punctuation", value: character })
    index += 1
  }
  return tokens
}
