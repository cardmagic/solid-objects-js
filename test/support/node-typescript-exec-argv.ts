import { fileURLToPath } from "node:url"

const sourceHooksPath = fileURLToPath(new URL("./register-source-hooks.mjs", import.meta.url))
const transformHooksPath = fileURLToPath(
  new URL("./register-typescript-transform-hooks.mjs", import.meta.url),
)

// Node 26 removed `--experimental-transform-types`, so fall back to esbuild for
// the repository TypeScript sources that need type transformation.
export function nodeTypeScriptExecArgv(
  acceptsTransformTypes = process.allowedNodeEnvironmentFlags.has("--experimental-transform-types"),
): string[] {
  if (acceptsTransformTypes) {
    return [
      "--experimental-transform-types",
      "--disable-warning=ExperimentalWarning",
      "--import",
      sourceHooksPath,
    ]
  }
  return [
    "--disable-warning=ExperimentalWarning",
    // Node 26 deprecates module.register(), which the source hooks use.
    "--disable-warning=DEP0205",
    "--import",
    transformHooksPath,
  ]
}
