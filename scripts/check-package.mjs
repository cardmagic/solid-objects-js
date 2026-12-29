import fs from "node:fs"
import path from "node:path"

const moduleExtensions = [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"]
const controlFlowKeywords = new Set(["if", "while", "for", "with"])
const regexPrefixKeywords = new Set([
  "await",
  "case",
  "default",
  "delete",
  "do",
  "else",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
])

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
 * `zod` or one of its subpaths. Only module specifiers count: comments,
 * ordinary strings, regex literals, and member calls such as
 * `loader.import("zod")` are ignored. Type-only `import("zod")` references in
 * declarations count as imports.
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
      (beforePrevious.value === "import" || beforePrevious.value === "require") &&
      tokens[index - 3]?.value !== "."
    if (!isStaticImport && !isImportCall) continue
    if (token.value === "zod" || token.value.startsWith("zod/")) {
      specifiers.push(token.value)
    }
  }
  return [...new Set(specifiers)]
}

function tokensIn(source) {
  const tokens = []
  scanSource(source, 0, tokens, false)
  return tokens
}

function scanSource(source, start, tokens, stopAtClosingBrace) {
  let index = start
  let braceDepth = 0
  const parenContexts = []
  while (index < source.length) {
    const character = source[index]
    if (stopAtClosingBrace && character === "}" && braceDepth === 0) {
      return index + 1
    }
    if (/\s/.test(character)) {
      index += 1
      continue
    }
    if (index === 0 && character === "#" && source[index + 1] === "!") {
      const end = source.indexOf("\n", index)
      index = end === -1 ? source.length : end + 1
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
    if (
      character === "/" &&
      regexCanStartAfter(tokens[tokens.length - 1], tokens[tokens.length - 2])
    ) {
      index = scanRegex(source, index, tokens)
      continue
    }
    if (character === '"' || character === "'") {
      const { value, nextIndex } = scanQuotedString(source, index, character)
      tokens.push({ kind: "string", value })
      index = nextIndex
      continue
    }
    if (character === "`") {
      index = scanTemplate(source, index, tokens)
      continue
    }
    if (/[A-Za-z_$]/.test(character)) {
      let end = index + 1
      while (end < source.length && /[\w$]/.test(source[end])) end += 1
      tokens.push({ kind: "identifier", value: source.slice(index, end) })
      index = end
      continue
    }
    if (/[0-9]/.test(character)) {
      let end = index + 1
      while (end < source.length && /[\w.$]/.test(source[end])) end += 1
      tokens.push({ kind: "number", value: source.slice(index, end) })
      index = end
      continue
    }
    if (character === "{") braceDepth += 1
    if (character === "}") braceDepth -= 1
    if (character === "(") parenContexts.push(tokens[tokens.length - 1]?.value)
    if (character === ")") {
      const closes = parenContexts.pop()
      tokens.push({ kind: "punctuation", value: character, closes })
    } else {
      tokens.push({ kind: "punctuation", value: character })
    }
    index += 1
  }
  return index
}

function regexCanStartAfter(previous, beforePrevious) {
  if (previous === undefined) return true
  if (previous.kind === "identifier") return regexPrefixKeywords.has(previous.value)
  if (previous.kind !== "punctuation") return false
  if (previous.value === "]") return false
  if (previous.value === ")") return controlFlowKeywords.has(previous.closes)
  if (previous.value === "}") return false
  if (
    (previous.value === "+" || previous.value === "-") &&
    beforePrevious?.value === previous.value
  ) {
    return false
  }
  return true
}

function scanRegex(source, index, tokens) {
  let cursor = index + 1
  let inCharacterClass = false
  while (cursor < source.length) {
    const character = source[cursor]
    if (character === "\\") {
      cursor += 2
      continue
    }
    if (character === "\n" || character === "\r") break
    if (character === "[") {
      inCharacterClass = true
    } else if (character === "]") {
      inCharacterClass = false
    } else if (character === "/" && !inCharacterClass) {
      cursor += 1
      while (cursor < source.length && /[a-z]/i.test(source[cursor])) cursor += 1
      break
    }
    cursor += 1
  }
  tokens.push({ kind: "regex", value: "" })
  return cursor
}

function scanQuotedString(source, index, quote) {
  let value = ""
  let cursor = index + 1
  while (cursor < source.length && source[cursor] !== quote) {
    if (source[cursor] === "\n" || source[cursor] === "\r") break
    if (source[cursor] === "\\") {
      const escaped = source[cursor + 1]
      if (escaped !== undefined) value += escaped
      cursor += 2
      continue
    }
    value += source[cursor]
    cursor += 1
  }
  return { value, nextIndex: cursor + 1 }
}

function scanTemplate(source, index, tokens) {
  let cursor = index + 1
  let chunk = ""
  let hasInterpolation = false
  while (cursor < source.length) {
    const character = source[cursor]
    if (character === "\\") {
      const escaped = source[cursor + 1]
      if (escaped !== undefined && !hasInterpolation) chunk += escaped
      cursor += 2
      continue
    }
    if (character === "`") {
      if (!hasInterpolation) tokens.push({ kind: "string", value: chunk })
      return cursor + 1
    }
    if (character === "$" && source[cursor + 1] === "{") {
      hasInterpolation = true
      cursor = scanSource(source, cursor + 2, tokens, true)
      continue
    }
    if (!hasInterpolation) chunk += character
    cursor += 1
  }
  return cursor
}
