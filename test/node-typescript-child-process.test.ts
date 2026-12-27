import { execFile } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import { nodeTypeScriptExecArgv } from "./support/node-typescript-exec-argv.js"

const run = promisify(execFile)
const errorsPath = fileURLToPath(new URL("../src/errors.ts", import.meta.url))
const sourceHooksPath = fileURLToPath(
  new URL("./support/register-source-hooks.mjs", import.meta.url),
)
const transformHooksPath = fileURLToPath(
  new URL("./support/register-typescript-transform-hooks.mjs", import.meta.url),
)
const importParameterProperty = `const { ActorSetupFailed } = await import(${JSON.stringify(pathToFileURL(errorsPath).href)})
const { configureLiveSignals } = await import("solid-objects/signals")
const error = new ActorSetupFailed("boom")
console.log(JSON.stringify({ name: error.name, setupError: error.setupError, liveSignals: typeof configureLiveSignals }))`
const expectedOutput = { name: "ActorSetupFailed", setupError: "boom", liveSignals: "function" }

describe("node TypeScript child process arguments", () => {
  it("keeps --experimental-transform-types when Node accepts the flag", () => {
    expect(nodeTypeScriptExecArgv(true)).toEqual([
      "--experimental-transform-types",
      "--disable-warning=ExperimentalWarning",
      "--import",
      sourceHooksPath,
    ])
  })

  it("uses the esbuild transform hooks when Node rejects --experimental-transform-types", () => {
    expect(nodeTypeScriptExecArgv(false)).toEqual([
      "--disable-warning=ExperimentalWarning",
      "--disable-warning=DEP0205",
      "--import",
      transformHooksPath,
    ])
  })

  it("runs a parameter-property module with the current Node arguments", async () => {
    const { stdout } = await run(process.execPath, [
      ...nodeTypeScriptExecArgv(),
      "--input-type=module",
      "--eval",
      importParameterProperty,
    ])
    expect(JSON.parse(stdout)).toEqual(expectedOutput)
  })

  it("runs a parameter-property module with the transform hook arguments", async () => {
    const { stdout } = await run(process.execPath, [
      ...nodeTypeScriptExecArgv(false),
      "--input-type=module",
      "--eval",
      importParameterProperty,
    ])
    expect(JSON.parse(stdout)).toEqual(expectedOutput)
  })
})
