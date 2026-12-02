import path from "node:path"
import { API } from "typescript/unstable/sync"

const defaultProjects = ["tsconfig.json", "tsconfig.cloudflare.json"]

/**
 * TypeScript 7's root export is version-only. Until the stable 7.1 API lands,
 * programmatic access goes through typescript/unstable/*.
 *
 * Run `callback` with source files loaded from the given tsconfig projects,
 * then dispose the compiler session.
 */
export function withTypeScriptSources(callback, options = {}) {
  const cwd = options.cwd ?? process.cwd()
  const api = new API({ cwd })
  let snapshot
  try {
    snapshot = api.updateSnapshot({
      openProjects: (options.projects ?? defaultProjects).map((file) => path.resolve(cwd, file)),
    })
    const sources = new Map()
    for (const project of snapshot.getProjects()) {
      for (const fileName of project.program.getSourceFileNames()) {
        const resolved = path.resolve(fileName)
        if (sources.has(resolved)) continue
        const source = project.program.getSourceFile(fileName)
        if (source) sources.set(resolved, source)
      }
    }
    return callback({
      getSourceFile(filePath) {
        const resolved = path.resolve(filePath)
        const source = sources.get(resolved)
        if (!source) {
          throw new Error(`TypeScript 7 did not load a source file for ${resolved}`)
        }
        return source
      },
    })
  } finally {
    snapshot?.dispose()
    api.close()
  }
}
