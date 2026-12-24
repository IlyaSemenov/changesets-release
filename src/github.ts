import { type Context, logDetail, logWarning, ReleaseError } from "./context"
import {
  captureCommand,
  type CommandResult,
  describeFailure,
  runCommand,
  runCommandWithStatus,
} from "./exec"
import { retryCommand } from "./retry"

/** Arguments that select github.com, the only supported GitHub host, even when gh defaults to an Enterprise host. */
const githubHostArgs = ["--hostname", "github.com"]

/** Repository permissions that allow creating releases. */
const writePermissions = new Set(["ADMIN", "MAINTAIN", "WRITE"])

/**
 * Resolves the GitHub repository of a Git remote URL with the GitHub CLI.
 *
 * When `gh` is not logged in to github.com, runs `gh auth login` if `login` is set, letting gh ask for credentials in the terminal.
 * Fails with instructions when `gh` is not logged in, the remote is not on GitHub, or the user cannot create releases there.
 */
export async function resolveGitHubRepo(
  ctx: Context,
  remoteUrl: string,
  { login }: { login: boolean },
): Promise<GitHubRepo> {
  const args = ["repo", "view", remoteUrl, "--json", "nameWithOwner,viewerPermission,isPrivate"]
  let result = await captureGitHubRead(ctx, args)
  // Only a missing token is fixed by logging in; other failures, such as an unreachable GitHub or a remote outside GitHub, are reported.
  // `gh auth token` checks only the github.com token, unlike `gh auth status`, which validates every account and fails when GitHub is unreachable.
  if (
    result.code !== 0 &&
    login &&
    (await captureCommand(ctx, "gh", ["auth", "token", ...githubHostArgs])).code !== 0
  ) {
    logWarning(ctx, "GitHub CLI is not logged in.")
    await runCommand(ctx, "gh", ["auth", "login", ...githubHostArgs])
    result = await captureGitHubRead(ctx, args)
  }
  if (result.code !== 0) {
    throw new ReleaseError(
      [
        `Cannot access the GitHub repository of ${remoteUrl} with the GitHub CLI.`,
        result.stderr.trim(),
        "Log in with `gh auth login` and make sure the remote is a GitHub repository.",
      ]
        .filter(Boolean)
        .join("\n"),
    )
  }
  const { nameWithOwner, viewerPermission, isPrivate } = JSON.parse(result.stdout) as {
    nameWithOwner: string
    viewerPermission: string
    isPrivate: boolean
  }
  if (!writePermissions.has(viewerPermission)) {
    throw new ReleaseError(`Your GitHub account cannot create releases in ${nameWithOwner}.`)
  }
  return { name: nameWithOwner, private: isPrivate }
}

/**
 * Returns the GitHub repository as `OWNER/REPO` that the `repository` field of a `package.json` points to, or null for another host or a missing field.
 *
 * Accepts the forms that npm normalizes: a URL, `github:owner/repo`, `owner/repo`, or an object with `url`.
 */
export function parseGitHubRepository(repository: unknown): string | null {
  const url =
    typeof repository === "string" ? repository : (repository as { url?: unknown } | null)?.url
  if (typeof url !== "string") {
    return null
  }
  const match =
    /^(?:github:)?([\w.-]+\/[\w.-]+)$/.exec(url) ??
    /^(?:git\+)?(?:https?|ssh|git):\/\/(?:[^@/]+@)?github\.com[/:]([\w.-]+\/[\w.-]+)\/?$/.exec(
      url,
    ) ??
    /^git@github\.com:([\w.-]+\/[\w.-]+)$/.exec(url)
  return match ? match[1]!.replace(/\.git$/, "") : null
}

/** A GitHub repository. */
export interface GitHubRepo {
  /** Repository as `OWNER/REPO`. */
  name: string
  private: boolean
}

/** State of the GitHub Release of a tag. */
export type GitHubReleaseState = "missing" | "draft" | "published"

/** Returns whether a GitHub Release exists for a tag and whether it is a draft. */
export async function getGitHubReleaseState(
  ctx: Context,
  repo: string,
  tag: string,
): Promise<GitHubReleaseState> {
  const [owner, name] = repo.split("/")
  const query =
    "query($owner: String!, $name: String!, $tag: String!) { repository(owner: $owner, name: $name) { release(tagName: $tag) { isDraft } } }"
  const args = [
    "api",
    "graphql",
    "-f",
    `query=${query}`,
    "-f",
    `owner=${owner}`,
    "-f",
    `name=${name}`,
    "-f",
    `tag=${tag}`,
  ]
  const result = await captureGitHubRead(ctx, args)
  if (result.code !== 0) {
    throw new ReleaseError(describeFailure("gh", args, result))
  }
  const response = JSON.parse(result.stdout) as {
    data: { repository: { release: { isDraft: boolean } | null } }
  }
  const release = response.data.repository.release
  return release === null ? "missing" : release.isDraft ? "draft" : "published"
}

/**
 * Creates a GitHub Release for an existing remote tag, titled with the tag name.
 *
 * `latest` makes the release take the `Latest` mark or leave it where it is; without it, GitHub decides.
 * When gh exits with code 1, succeeds anyway if GitHub has a published release for the tag, whoever created it, as when the connection drops before the response.
 */
export async function createGitHubRelease(
  ctx: Context,
  repo: string,
  release: { tag: string; notes: string; prerelease: boolean; latest: boolean | undefined },
) {
  const args = [
    "release",
    "create",
    release.tag,
    "--repo",
    repo,
    "--title",
    release.tag,
    "--notes-file",
    "-",
    "--verify-tag",
  ]
  if (release.prerelease) {
    args.push("--prerelease")
  }
  if (release.latest !== undefined) {
    args.push(release.latest ? "--latest" : "--latest=false")
  }
  const result = await runCommandWithStatus(ctx, "gh", args, { input: release.notes })
  if (result.code === 0) {
    return
  }
  const failure = new ReleaseError(describeFailure("gh", args, result))
  // Other codes mean a missing login or an interruption.
  if (result.code !== 1) {
    throw failure
  }
  // Checked whatever the reason is: the command may share the terminal, which hides why it failed.
  logDetail(ctx, `Checking for a GitHub Release for ${release.tag}`)
  let state: GitHubReleaseState
  try {
    state = await getGitHubReleaseState(ctx, repo, release.tag)
  } catch (error) {
    if (!(error instanceof ReleaseError)) {
      throw error
    }
    logDetail(ctx, ctx.signal?.aborted ? "Stopped checking the release." : error.message)
    throw failure
  }
  if (state !== "published") {
    logDetail(
      ctx,
      `GitHub ${state === "draft" ? "lists only a draft" : "does not list a release"} for ${release.tag}.`,
    )
    throw failure
  }
  logDetail(ctx, `GitHub lists a published release for ${release.tag}.`)
}

/** A CI check of a commit: a check run, such as a GitHub Actions job, or a commit status. */
export interface CommitCheck {
  name: string
  /** `waiting` is a check run awaiting approval, such as a deployment to a protected environment. */
  state: "pending" | "waiting" | "success" | "failure"
  /** Page with the check details, if GitHub has one. */
  url: string | null
}

/** Check run conclusions that do not block a release; branch protection accepts them too. */
const passingConclusions = new Set(["success", "neutral", "skipped"])

/**
 * Lists the latest check runs and commit statuses of a commit.
 *
 * A completed check run passes with a conclusion that branch protection accepts and fails with any other, such as `cancelled` or `timed_out`.
 * Fails with `GitHubAccessError` when the token cannot access the checks or the repository.
 */
export async function listCommitChecks(
  ctx: Context,
  repo: string,
  commit: string,
): Promise<CommitCheck[]> {
  const runs = await readJsonLines<{
    name: string
    status: string
    conclusion: string | null
    html_url: string | null
  }>(
    ctx,
    `repos/${repo}/commits/${commit}/check-runs?per_page=100`,
    ".check_runs[] | {name, status, conclusion, html_url}",
    { paginate: true },
  )
  const statuses = await readJsonLines<{
    context: string
    state: string
    target_url: string | null
  }>(
    ctx,
    `repos/${repo}/commits/${commit}/status?per_page=100`,
    ".statuses[] | {context, state, target_url}",
    { paginate: true },
  )
  return [
    ...runs.map(run => ({
      name: run.name,
      state: getCheckRunState(run.status, run.conclusion),
      url: run.html_url,
    })),
    ...statuses.map(status => ({
      name: status.context,
      state: getStatusState(status.state),
      url: status.target_url || null,
    })),
  ]
}

function getCheckRunState(status: string, conclusion: string | null): CommitCheck["state"] {
  if (status === "waiting") {
    return "waiting"
  }
  if (status !== "completed") {
    return "pending"
  }
  return conclusion !== null && passingConclusions.has(conclusion) ? "success" : "failure"
}

/** Maps a commit status state, which is `error` or `failure` when it fails. */
function getStatusState(state: string): CommitCheck["state"] {
  return state === "pending" || state === "success" ? state : "failure"
}

/** State of a GitHub Actions workflow, such as `active` or `disabled_manually`, or null when GitHub does not know the workflow. */
export async function getWorkflowState(ctx: Context, repo: string, workflow: string) {
  try {
    const [workflowInfo] = await readJsonLines<{ state: string }>(
      ctx,
      `repos/${repo}/actions/workflows/${workflow}`,
      "{state}",
    )
    return workflowInfo!.state
  } catch (error) {
    if (error instanceof GitHubAccessError && error.status === 404) {
      return null
    }
    throw error
  }
}

/** A run of a GitHub Actions workflow. */
export interface WorkflowRun {
  id: number
  /** `completed`, or a state before completion, such as `queued`, `in_progress`, or `waiting`. */
  status: string
  /** Result of a completed run, such as `success` or `failure`. */
  conclusion: string | null
  /** Name of the branch that the run was started on, whose workflow file it uses. */
  branch: string
  url: string
}

const workflowRunFilter = "{id, status, conclusion, branch: .head_branch, url: .html_url}"

/** Lists the latest runs of a workflow started by `workflow_dispatch`, newest first, or none when GitHub does not know the workflow. */
export async function listWorkflowRuns(ctx: Context, repo: string, workflow: string) {
  try {
    return await readJsonLines<WorkflowRun>(
      ctx,
      `repos/${repo}/actions/workflows/${workflow}/runs?event=workflow_dispatch&per_page=20`,
      `.workflow_runs[] | ${workflowRunFilter}`,
    )
  } catch (error) {
    if (error instanceof GitHubAccessError && error.status === 404) {
      return []
    }
    throw error
  }
}

/** Reads a run of a GitHub Actions workflow. */
export async function getWorkflowRun(ctx: Context, repo: string, id: number) {
  const [run] = await readJsonLines<WorkflowRun>(
    ctx,
    `repos/${repo}/actions/runs/${id}`,
    workflowRunFilter,
  )
  return run!
}

/**
 * Starts a workflow with `workflow_dispatch` on a branch, with the workflow file of that branch, and returns whether it passed `optionalInputs`.
 *
 * Dispatches again without `optionalInputs` when GitHub rejects inputs that the workflow does not declare; a rejected dispatch starts no run.
 * Also retries when gh could not connect while reading the workflow, before it requests a run.
 * Calls `beforeRetry` before each repeated dispatch.
 * Returns `UnconfirmedDispatchError` when GitHub may have started a run although gh failed, and fails with `ReleaseError` when no run was started.
 */
export async function dispatchWorkflow(
  ctx: Context,
  repo: string,
  workflow: string,
  ref: string,
  inputs: Record<string, string>,
  {
    optionalInputs = {},
    beforeRetry,
  }: { optionalInputs?: Record<string, string>; beforeRetry?: () => Promise<void> } = {},
): Promise<boolean | UnconfirmedDispatchError> {
  const formatArgs = (fields: Record<string, string>) => [
    "workflow",
    "run",
    workflow,
    "--repo",
    repo,
    "--ref",
    ref,
    ...Object.entries(fields).flatMap(([name, value]) => ["-f", `${name}=${value}`]),
  ]
  const dispatch = (args: string[]) =>
    retryCommand(ctx, "a GitHub request", isUnsentDispatchFailure, async attempt => {
      if (attempt > 1) {
        await beforeRetry?.()
      }
      return captureCommand(ctx, "gh", args)
    })
  let args = formatArgs({ ...inputs, ...optionalInputs })
  let result = await dispatch(args)
  const passedOptional =
    result.code === 0 ||
    Object.keys(optionalInputs).length === 0 ||
    // GitHub answers 422 "Unexpected inputs provided: [...]".
    !result.stderr.includes("Unexpected inputs provided")
  if (!passedOptional) {
    await beforeRetry?.()
    args = formatArgs(inputs)
    result = await dispatch(args)
  }
  if (result.code !== 0) {
    const message = describeFailure("gh", args, result)
    if (isTemporaryGitHubFailure(result) && !isUnsentDispatchFailure(result)) {
      return new UnconfirmedDispatchError(message)
    }
    throw new ReleaseError(message)
  }
  return passedOptional
}

/**
 * Checks whether `gh workflow run` failed to connect while reading the workflow with a GET request, which it does before it requests a run.
 *
 * Other failures, including unrecognized ones, may have started a run: some errors of gh do not tell which request failed.
 */
export function isUnsentDispatchFailure({ code, stderr }: CommandResult) {
  return code === 1 && stderr.startsWith('Get "https:')
}

/** A failure to dispatch a workflow that does not tell whether GitHub has started a run, such as a connection that drops before the response. */
export class UnconfirmedDispatchError extends ReleaseError {
  override name = "UnconfirmedDispatchError"
}

/** A failure of a GitHub API request that GitHub refused, such as for a token without access to the resource. */
export class GitHubAccessError extends ReleaseError {
  override name = "GitHubAccessError"

  constructor(
    message: string,
    /** HTTP status of the refusal: 403 or 404. */
    readonly status: number,
  ) {
    super(message)
  }
}

/**
 * Reads a GitHub REST API resource, or every page of a list with `paginate`, and returns the values that a jq filter selects.
 *
 * Fails with `GitHubAccessError` when gh reports that GitHub refused access with 403 or 404, and with `ReleaseError` on other failures, such as persistent network errors, exceeded rate limits, and refusals whose status gh does not report.
 */
async function readJsonLines<T>(
  ctx: Context,
  endpoint: string,
  filter: string,
  { paginate = false } = {},
) {
  const args = ["api", ...(paginate ? ["--paginate"] : []), endpoint, "--jq", filter]
  const result = await captureGitHubRead(ctx, args)
  if (result.code !== 0) {
    // Look for `(HTTP <status>)` in the error output of gh; GitHub also answers 403 when a rate limit is exceeded.
    const status = /\(HTTP (40[34])\)/.exec(result.stderr)?.[1]
    const message = describeFailure("gh", args, result)
    if (status && !/rate limit/i.test(result.stderr)) {
      throw new GitHubAccessError(message, Number(status))
    }
    throw new ReleaseError(message)
  }
  return result.stdout
    .split("\n")
    .filter(Boolean)
    .map(line => JSON.parse(line) as T)
}

/**
 * Runs a gh command that only reads from GitHub, and captures its output.
 *
 * Retries temporary failures and returns the result of the last attempt.
 * Commands that change something must not use it: a dropped connection does not prove that GitHub did not apply the change.
 */
function captureGitHubRead(ctx: Context, args: string[]): Promise<CommandResult> {
  return retryCommand(ctx, "a GitHub request", isTemporaryGitHubFailure, () =>
    captureCommand(ctx, "gh", args),
  )
}

/**
 * Checks whether a failed gh command may succeed when run again: any failure with exit code 1 that is not a recognized refusal.
 *
 * Unrecognized failures count as temporary because gh may hide what happened.
 * With `--jq`, it reports an error page that is not JSON as a JSON parse error, without the HTTP status.
 * When the connection drops while gh reads the body, its error output may contain only `unexpected EOF`.
 * Recognized refusals are:
 * - an HTTP 4xx status in the error output, such as `(HTTP 404)`;
 * - an exceeded rate limit, which `gh api graphql` reports without a status;
 * - a repository that does not exist, which gh commands other than `gh api` report as `GraphQL: Could not resolve to a Repository`;
 * - a malformed token, which fails before the request is sent.
 * A missing login, for which gh exits with code 4, and an interruption are not temporary either.
 */
export function isTemporaryGitHubFailure({ code, stderr }: CommandResult) {
  return (
    code === 1 &&
    !/\bHTTP 4\d\d\b/.test(stderr) &&
    !/rate limit/i.test(stderr) &&
    !/^GraphQL: Could not resolve to /m.test(stderr) &&
    !/: net\/http: invalid header field value/.test(stderr)
  )
}
