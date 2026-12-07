import { spawn } from "node:child_process"
import { once } from "node:events"
import { expect, it } from "vitest"
import { waitUntilStopped } from "../examples/fencing/stop.js"

it("names the step and shows the output when the process exits before it stops", async () => {
  const child = spawn(
    process.execPath,
    ["-e", "process.stderr.write('runtime.run() failed'); process.exit(1)"],
    { stdio: ["ignore", "ignore", "pipe"] },
  )
  let stderr = ""
  child.stderr.on("data", (chunk) => {
    stderr += chunk
  })
  await once(child, "close")

  await expect(
    waitUntilStopped({
      recipeProcess: { child, output: () => stderr },
      timeoutMilliseconds: 1_000,
    }),
  ).rejects.toThrow("the first process exited before it stopped\nruntime.run() failed")
})
