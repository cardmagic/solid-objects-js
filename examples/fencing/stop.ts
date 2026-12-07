import { execFileSync, type ChildProcess } from "node:child_process"

export interface StoppableProcess {
  child: ChildProcess
  output(): string
}

export function isRunning({ child }: { child: ChildProcess }): boolean {
  return child.exitCode === null && child.signalCode === null
}

export async function waitUntilStopped(options: {
  recipeProcess: StoppableProcess
  timeoutMilliseconds: number
}): Promise<void> {
  const { recipeProcess, timeoutMilliseconds } = options
  const deadline = Date.now() + timeoutMilliseconds
  while (processState(recipeProcess) !== "T") {
    if (Date.now() > deadline) throw new Error("the first process did not stop after SIGSTOP")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function processState(recipeProcess: StoppableProcess): string {
  const { child } = recipeProcess
  if (!isRunning(recipeProcess)) {
    throw new Error(`the first process exited before it stopped\n${recipeProcess.output()}`)
  }
  return execFileSync("ps", ["-o", "stat=", "-p", String(child.pid)], { encoding: "utf8" })
    .trim()
    .charAt(0)
}
