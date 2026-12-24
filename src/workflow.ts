// The publishing workflow on GitHub Actions: dispatching it for a release commit and following its run.
import {
  type Context,
  delay,
  logDetail,
  logDone,
  logStep,
  logWarning,
  ReleaseError,
} from "./context"
import {
  dispatchWorkflow,
  getWorkflowRun,
  getWorkflowState,
  listWorkflowRuns,
  parseGitHubRepository,
  UnconfirmedDispatchError,
  type WorkflowRun,
} from "./github"
import type { RepoFileReader } from "./project"
import type { TrustedPublisher } from "./trusted-publishing"

/** File name of the publishing workflow; npm trusted publishing identifies the publisher by it. */
export const publishWorkflowFile = "publish.yml"

/** Path of the publishing workflow in the repository. */
export const publishWorkflowPath = `.github/workflows/${publishWorkflowFile}`

/** Returns the publishing workflow of a GitHub repository, given as `OWNER/REPO`, as the trusted publisher of its packages. */
export function getPublishWorkflowPublisher(repo: string): TrustedPublisher {
  return {
    repositoryUrl: `https://github.com/${repo}`,
    isRepository: repository =>
      parseGitHubRepository(repository)?.toLowerCase() === repo.toLowerCase(),
    // GitHub Actions sets the variable only for jobs with `id-token: write`.
    canRequestOidcToken: env => Boolean(env.ACTIONS_ID_TOKEN_REQUEST_URL),
    oidcAdvice: "Grant the workflow `id-token: write` in `permissions`.",
  }
}

/** Lookups of a dispatched run before giving up on following it; GitHub usually lists a run within seconds. */
const runLookupAttempts = 10

/** Longest interval between lookups of a dispatched run, in milliseconds. */
const runLookupInterval = 2_000

/**
 * Checks whether a repository has the publishing workflow: its file runs `changesets-release ci`.
 *
 * Another workflow with the same file name, such as one that publishes on tags, must not make releases dispatch it.
 * `read` reads files of the repository, by their paths from its root.
 */
export async function hasPublishWorkflow(read: RepoFileReader) {
  return (await read(publishWorkflowPath))?.includes("changesets-release ci") ?? false
}

/** Returns the page that lists the runs of the publishing workflow. */
export function getPublishWorkflowUrl(repo: string) {
  return `https://github.com/${repo}/actions/workflows/${publishWorkflowFile}`
}

/** Fails unless GitHub knows the publishing workflow of a repository and it is enabled. */
export async function assertPublishWorkflowActive(ctx: Context, repo: string) {
  const state = await getWorkflowState(ctx, repo, publishWorkflowFile)
  if (state === null) {
    throw new ReleaseError(
      `GitHub does not know ${publishWorkflowPath} in ${repo}. Push it to the base branch first.`,
    )
  }
  if (state !== "active") {
    throw new ReleaseError(
      `${publishWorkflowPath} is not enabled in ${repo} (${state}). Enable it on ${getPublishWorkflowUrl(repo)}.`,
    )
  }
}

/** Lists the runs of the publishing workflow on any branch that have not completed, newest first. */
export async function listActivePublishRuns(ctx: Context, repo: string) {
  const runs = await listWorkflowRuns(ctx, repo, publishWorkflowFile)
  return runs.filter(run => run.status !== "completed")
}

/** Checks whether a run was started on a branch, given by its full name, such as `refs/heads/main`. */
export function isRunOnBranch(run: WorkflowRun, branchRef: string) {
  return `refs/heads/${run.branch}` === branchRef
}

/**
 * Dispatches the publishing workflow for a release commit on the base branch, and returns a run on that branch that was not listed before the dispatch.
 *
 * The run may come from another dispatch at the same moment, which is safe to follow: a run on the base branch succeeds only when it has finished the newest release commit there.
 * A run on another branch proves nothing, since it uses the workflow file of its branch.
 *
 * `versions` lists the package versions of the release, as its subject does, for the name of the run.
 * Fails without dispatching while a run is in progress, since it may be publishing the release, or when it cannot read the runs.
 * When the dispatch fails without telling whether GitHub started a run, looks for the run, and fails with that failure when it does not find one.
 * After a successful dispatch, prints why and returns null when GitHub does not list the run in time, reading the runs fails with a `ReleaseError`, or Ctrl+C stops the lookup.
 */
export async function dispatchPublication(
  ctx: Context,
  repo: string,
  branchRef: string,
  commit: string,
  versions: string,
): Promise<WorkflowRun | null> {
  let previous = new Set<number>()
  const checkRuns = async () => {
    const runs = await listWorkflowRuns(ctx, repo, publishWorkflowFile)
    const active = runs.find(run => run.status !== "completed")
    if (active) {
      throw new ReleaseError(
        `A run of the publishing workflow is in progress: ${active.url}\nWait for it to finish.`,
      )
    }
    previous = new Set(runs.map(run => run.id))
  }
  await checkRuns()
  logStep(ctx, `Dispatching ${publishWorkflowFile} for ${commit.slice(0, 7)}`)
  const dispatchResult = await dispatchWorkflow(
    ctx,
    repo,
    publishWorkflowFile,
    branchRef,
    { commit },
    // Another run may start before a repeated dispatch.
    { optionalInputs: { versions }, beforeRetry: checkRuns },
  )
  if (dispatchResult instanceof UnconfirmedDispatchError) {
    logDetail(ctx, `${dispatchResult.message}\nChecking whether GitHub started the workflow`)
  } else if (!dispatchResult) {
    // Workflows copied from an older template do not declare `versions`.
    logDetail(
      ctx,
      `${publishWorkflowPath} does not declare the \`versions\` input. Update it from the template in the changesets-release README to name runs after the released versions.`,
    )
  }
  let run: WorkflowRun | null = null
  try {
    run = await findDispatchedRun(ctx, repo, branchRef, previous)
  } catch (error) {
    if (!(error instanceof ReleaseError)) {
      throw error
    }
    logDetail(ctx, ctx.signal?.aborted ? "Stopped looking for the run." : error.message)
  }
  if (!run && dispatchResult instanceof UnconfirmedDispatchError) {
    throw dispatchResult
  }
  return run
}

/** Looks for a run of the publishing workflow on a branch that is not among `previous` runs, and returns null when GitHub does not list it in time. */
async function findDispatchedRun(
  ctx: Context,
  repo: string,
  branchRef: string,
  previous: Set<number>,
) {
  for (let attempt = 1; ; attempt++) {
    const runs = await listWorkflowRuns(ctx, repo, publishWorkflowFile)
    const run = runs.find(entry => !previous.has(entry.id) && isRunOnBranch(entry, branchRef))
    if (run) {
      return run
    }
    if (attempt >= runLookupAttempts) {
      logDetail(ctx, `GitHub has not listed a new run on ${branchRef.replace("refs/heads/", "")}.`)
      return null
    }
    if (attempt === 1) {
      logDetail(ctx, "Waiting for GitHub to list the run")
    }
    await delay(ctx, Math.min(ctx.pollInterval, runLookupInterval))
  }
}

/**
 * Waits until a run of the publishing workflow completes, and fails when it completes without success.
 *
 * Ctrl+C or a `ReleaseError` while reading the run stops waiting without failing, leaving the result to check on GitHub.
 */
export async function watchPublishRun(ctx: Context, repo: string, run: WorkflowRun) {
  logStep(ctx, "Waiting for the publishing workflow")
  logDetail(ctx, `${run.url}\nThe workflow continues if you close the terminal.`)
  let current = run
  try {
    while (current.status !== "completed") {
      await delay(ctx, ctx.pollInterval)
      current = await getWorkflowRun(ctx, repo, run.id)
    }
  } catch (error) {
    if (ctx.signal?.aborted) {
      logWarning(ctx, `Stopped waiting. The workflow continues on GitHub: ${run.url}`)
      return
    }
    if (!(error instanceof ReleaseError)) {
      throw error
    }
    logDetail(ctx, error.message)
    logWarning(ctx, `Cannot read the workflow run status. Check the result on GitHub: ${run.url}`)
    return
  }
  if (current.conclusion !== "success") {
    throw new ReleaseError(
      `The publishing workflow ended with ${current.conclusion ?? "no conclusion"}: ${run.url}`,
    )
  }
  logDone(ctx, `The publishing workflow succeeded: ${run.url}`)
}
