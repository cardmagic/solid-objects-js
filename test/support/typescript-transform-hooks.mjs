import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { resolve as resolveSource } from "./source-hooks.mjs"

const repositoryRoot = new URL("../../", import.meta.url)
let esbuild

function typescriptTransform() {
  if (!esbuild) {
    const require = createRequire(import.meta.url)
    esbuild = createRequire(require.resolve("vite"))("esbuild")
  }
  return esbuild
}

export async function resolve(specifier, context, nextResolve) {
  return resolveSource(specifier, context, nextResolve)
}

export async function load(url, context, nextLoad) {
  if (!url.startsWith(repositoryRoot.href) || !url.endsWith(".ts") || url.endsWith(".d.ts")) {
    return nextLoad(url, context)
  }
  const source = await readFile(fileURLToPath(url), "utf8")
  const { code } = typescriptTransform().transformSync(source, {
    loader: "ts",
    format: "esm",
    sourcefile: fileURLToPath(url),
    sourcemap: "inline",
  })
  return { format: "module", source: code, shortCircuit: true }
}
