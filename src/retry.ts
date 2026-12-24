import { type Context, delay, logDetail } from "./context"
import type { CommandResult } from "./exec"

/** Pauses before the second and later attempts of a command, in milliseconds; their number limits the retries. */
const retryPauses = [1_000, 2_000, 4_000, 8_000]

/**
 * Runs a command again after temporary failures, with growing pauses, and returns the result of the last attempt.
 *
 * `name` tells the user what is retried, such as `a GitHub request`.
 * `run` gets the number of the attempt, starting with 1.
 * It must be safe to repeat after every failure that `isTemporaryFailure` accepts, even when the failed attempt has taken effect.
 */
export async function retryCommand(
  ctx: Context,
  name: string,
  isTemporaryFailure: (result: CommandResult) => boolean,
  run: (attempt: number) => Promise<CommandResult>,
): Promise<CommandResult> {
  for (let attempt = 1; ; attempt++) {
    const result = await run(attempt)
    const pause = retryPauses[attempt - 1]
    if (result.code === 0 || pause === undefined || !isTemporaryFailure(result)) {
      return result
    }
    // The error output is empty when the command shares the terminal, which already shows the reason.
    const reason = result.stderr.trim().split("\n")[0]
    logDetail(ctx, `Retrying ${name}${reason ? `: ${reason}` : ""}`)
    await delay(ctx, Math.min(ctx.pollInterval, pause))
  }
}
