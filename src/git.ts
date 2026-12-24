import { type Context, logDetail, ReleaseError } from "./context"
import {
  captureCommand,
  type CommandResult,
  describeFailure,
  readCommand,
  runCommand,
  runCommandWithStatus,
} from "./exec"
import { retryCommand } from "./retry"

/** Branch tracking configuration of the current branch. */
export interface Upstream {
  /** Remote name, such as `origin`. */
  remote: string
  /** Full name of the branch on the remote, such as `refs/heads/main`. */
  mergeRef: string
  /** Local remote-tracking ref, such as `refs/remotes/origin/main`. */
  trackingRef: string
  /** Short name of the remote-tracking branch for messages, such as `origin/main`. */
  name: string
}

/** Returns the root of the Git work tree containing the project, or null outside a repository. */
export async function getWorkTreeRoot(ctx: Context) {
  const result = await captureCommand(ctx, "git", ["rev-parse", "--show-toplevel"])
  return result.code === 0 ? result.stdout.trim() : null
}

/** Lists paths with uncommitted changes, including untracked files. */
export async function listChangedPaths(ctx: Context, cwd = ctx.cwd) {
  // Not trimmed: an entry starts with a status column that can be a space.
  const result = await captureCommand(
    ctx,
    "git",
    ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    { cwd },
  )
  if (result.code !== 0) {
    throw new ReleaseError(`\`git status\` failed.\n${result.stderr.trim()}`)
  }
  // Each entry is "XY path"; a rename is followed by an extra entry with the original path.
  const entries = result.stdout.split("\0").filter(Boolean)
  const paths: string[] = []
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    paths.push(entry.slice(3))
    if (entry[0] === "R" || entry[0] === "C") {
      i++
    }
  }
  return paths.toSorted()
}

/** Returns the checked-out branch name, or null when HEAD is detached. */
export async function getCurrentBranch(ctx: Context) {
  const result = await captureCommand(ctx, "git", ["symbolic-ref", "--quiet", "--short", "HEAD"])
  return result.code === 0 ? result.stdout.trim() : null
}

/** Returns the upstream of a branch, or null when the branch does not track a remote branch. */
export async function getUpstream(ctx: Context, branch: string): Promise<Upstream | null> {
  const remote = await readConfig(ctx, `branch.${branch}.remote`)
  const mergeRef = await readConfig(ctx, `branch.${branch}.merge`)
  if (!remote || remote === "." || !mergeRef) {
    return null
  }
  const trackingRef = await readCommand(ctx, "git", [
    "rev-parse",
    "--symbolic-full-name",
    `${branch}@{upstream}`,
  ])
  return { remote, mergeRef, trackingRef, name: trackingRef.replace(/^refs\/remotes\//, "") }
}

/** Returns the URL of a remote. */
export function getRemoteUrl(ctx: Context, remote: string) {
  return readCommand(ctx, "git", ["remote", "get-url", remote])
}

/**
 * Updates remote-tracking branches of a remote.
 *
 * Tags are not fetched, so diverging local and remote tags cannot fail the fetch; they are compared with `getRemoteTagCommits`.
 */
export function fetchRemote(ctx: Context, remote: string) {
  return readRemote(ctx, ["fetch", "--quiet", "--no-tags", remote])
}

/** Resolves a revision to a commit hash, or returns null when it does not exist. */
export async function resolveCommit(ctx: Context, rev: string) {
  const result = await captureCommand(ctx, "git", [
    "rev-parse",
    "--verify",
    "--quiet",
    `${rev}^{commit}`,
  ])
  return result.code === 0 ? result.stdout.trim() : null
}

/** Checks whether a commit is reachable from another revision. */
export async function isAncestor(ctx: Context, commit: string, rev: string) {
  const result = await captureCommand(ctx, "git", ["merge-base", "--is-ancestor", commit, rev])
  return result.code === 0
}

/** Checks whether the repository is a shallow clone, which lacks older commits. */
export async function isShallowRepository(ctx: Context) {
  return (await readCommand(ctx, "git", ["rev-parse", "--is-shallow-repository"])) === "true"
}

/** Checks whether Git has a committer identity configured, which annotated tags need. */
export async function hasCommitterIdentity(ctx: Context) {
  return Boolean(ctx.env.GIT_COMMITTER_EMAIL || (await readConfig(ctx, "user.email")))
}

/** Returns the subject line of a commit. */
export function getCommitSubject(ctx: Context, rev: string) {
  return readCommand(ctx, "git", ["log", "-1", "--format=%s", rev])
}

/** A commit with its subject. */
export interface CommitInfo {
  hash: string
  subject: string
}

/** Lists non-merge commits reachable from a revision whose subject starts with a prefix, newest first. */
export async function listCommitsBySubjectPrefix(
  ctx: Context,
  prefix: string,
  rev: string,
): Promise<CommitInfo[]> {
  const output = await readCommand(ctx, "git", [
    "log",
    "--no-merges",
    "--fixed-strings",
    `--grep=${prefix}`,
    "--format=%H%x00%s",
    rev,
  ])
  return output
    .split("\n")
    .map(line => line.split("\0"))
    .filter(([hash, subject]) => hash && subject?.startsWith(prefix))
    .map(([hash, subject]) => ({ hash: hash!, subject: subject! }))
}

/** Lists the files a commit changes compared with its first parent, or all its files for a root commit. */
export async function listCommitPaths(ctx: Context, commit: string) {
  const output = await readCommand(ctx, "git", [
    "diff-tree",
    "--root",
    "--no-commit-id",
    "-r",
    "--name-only",
    "-z",
    commit,
  ])
  return output.split("\0").filter(Boolean)
}

/** Lists every file of a commit. */
export async function listCommitTreePaths(ctx: Context, commit: string) {
  const output = await readCommand(ctx, "git", ["ls-tree", "-r", "--name-only", "-z", commit])
  return output.split("\0").filter(Boolean)
}

/** Lists the tracked `package.json` files of a work tree at any depth. */
export async function listTrackedManifestPaths(ctx: Context, cwd = ctx.cwd) {
  const output = await readCommand(ctx, "git", ["ls-files", "-z", "--", ":(glob)**/package.json"], {
    cwd,
  })
  return output.split("\0").filter(Boolean)
}

/** Returns the commit a local tag points to, or null when the tag does not exist. */
export function getLocalTagCommit(ctx: Context, tag: string) {
  return resolveCommit(ctx, `refs/tags/${tag}`)
}

/** Returns the commits that tags point to on a remote; tags missing on the remote are absent from the result. */
export async function getRemoteTagCommits(ctx: Context, remote: string, tags: string[]) {
  const commits = new Map<string, string>()
  if (tags.length === 0) {
    return commits
  }
  // The peeled ref of an annotated tag is listed only when requested explicitly.
  const refs = tags.flatMap(tag => [`refs/tags/${tag}`, `refs/tags/${tag}^{}`])
  const output = await readRemote(ctx, ["ls-remote", "--tags", remote, ...refs])
  const hashes = new Map<string, string>()
  for (const line of output.split("\n")) {
    const [hash, name] = line.split("\t")
    if (hash && name) {
      hashes.set(name, hash)
    }
  }
  for (const tag of tags) {
    const commit = hashes.get(`refs/tags/${tag}^{}`) ?? hashes.get(`refs/tags/${tag}`)
    if (commit) {
      commits.set(tag, commit)
    }
  }
  return commits
}

/** Reads a file from a revision, or returns null when the revision or the file does not exist. */
export async function readFileAtRevision(ctx: Context, rev: string, path: string) {
  const result = await captureCommand(ctx, "git", ["show", `${rev}:${path}`])
  return result.code === 0 ? result.stdout : null
}

/** Returns access to the files of a commit, by their paths from the repository root. */
export function getCommitFiles(ctx: Context, rev: string) {
  return {
    read: (path: string) => readFileAtRevision(ctx, rev, path),
    exists: async (path: string) =>
      (await captureCommand(ctx, "git", ["cat-file", "-e", `${rev}:${path}`])).code === 0,
  }
}

/** Stages every change in the work tree and returns the hash of the resulting tree. */
export async function stageWorkTree(ctx: Context) {
  await readCommand(ctx, "git", ["add", "--all"])
  return readCommand(ctx, "git", ["write-tree"])
}

/** A file that differs between two trees. */
export interface TreeChange {
  /** Git's name-status letter: `A` when only the second tree has the file, `D` when only the first one has it, and another letter, such as `M`, when its content or mode differs. */
  status: string
  path: string
}

/** Lists files that differ between two trees, without detecting renames. */
export async function listTreeChanges(ctx: Context, from: string, to: string) {
  const output = await readCommand(ctx, "git", ["diff-tree", "-r", "--name-status", "-z", from, to])
  const fields = output.split("\0").filter(Boolean)
  const changes: TreeChange[] = []
  for (let i = 0; i + 1 < fields.length; i += 2) {
    changes.push({ status: fields[i]!, path: fields[i + 1]! })
  }
  return changes
}

/** Creates an annotated tag with the tag name as its message, as `changeset publish` does. */
export function createTag(ctx: Context, tag: string, commit: string) {
  return runCommand(ctx, "git", ["tag", "--annotate", tag, "--message", tag, commit])
}

/** Pushes a commit to a remote branch without forcing. */
export function pushCommit(ctx: Context, upstream: Upstream, commit: string) {
  return push(ctx, [upstream.remote, `${commit}:${upstream.mergeRef}`])
}

/** Pushes tags to a remote without forcing, all or none. */
export function pushTags(ctx: Context, remote: string, tags: string[]) {
  return push(ctx, ["--atomic", remote, ...tags.map(tag => `refs/tags/${tag}:refs/tags/${tag}`)])
}

/**
 * Runs `git push` with arguments, and again when it could not reach the remote, unless the remote already has every pushed ref.
 *
 * The arguments must not force the push, so that a repeated push cannot overwrite what others have pushed meanwhile.
 */
async function push(ctx: Context, args: string[]) {
  const pushArgs = ["push", ...args]
  let lastArgs = pushArgs
  // Git exits with 1 when the remote or a hook rejects the push.
  // A connection that drops during an HTTP upload also gives 1, so it is not retried.
  const result = await retryCommand(ctx, "`git push`", isTemporaryGitFailure, async attempt => {
    if (attempt > 1) {
      // The failed push may have shared the terminal, which hides why it failed, and may have reached the remote.
      // A captured dry run connects with the same access, so it shows a refusal and whether the remote is up to date, without running the pre-push hook.
      lastArgs = ["push", "--dry-run", "--no-verify", "--porcelain", ...args]
      const check = await captureRemoteCommand(ctx, lastArgs)
      if (check.code !== 0) {
        return check
      }
      if (isPushUpToDate(check.stdout)) {
        logDetail(ctx, "The remote is already up to date.")
        return check
      }
    }
    lastArgs = pushArgs
    return runCommandWithStatus(ctx, "git", pushArgs)
  })
  if (result.code !== 0) {
    throw new ReleaseError(describeFailure("git", lastArgs, result))
  }
}

/** Checks whether the output of a successful `git push --porcelain` reports that the remote already has every pushed ref. */
function isPushUpToDate(output: string) {
  // The line of a ref is "<flag>\t<from>:<to>\t<summary>", with the flag `=` for an up-to-date ref.
  const flags = output.split("\n").flatMap(line => /^(.)\t/.exec(line)?.[1] ?? [])
  return flags.length > 0 && flags.every(flag => flag === "=")
}

/**
 * Runs a Git command that contacts a remote without changing it, and returns its standard output without trailing whitespace.
 *
 * Retries temporary failures, and fails with the error output of the last attempt.
 */
async function readRemote(ctx: Context, args: string[]) {
  const result = await retryCommand(ctx, `\`git ${args[0]}\``, isTemporaryGitFailure, () =>
    captureRemoteCommand(ctx, args),
  )
  if (result.code !== 0) {
    throw new ReleaseError(describeFailure("git", args, result))
  }
  return result.stdout.trimEnd()
}

/** Runs a Git command that contacts a remote, and captures its output with untranslated messages, which `isTemporaryGitFailure` recognizes. */
function captureRemoteCommand(ctx: Context, args: string[]) {
  return captureCommand(ctx, "git", args, { env: { LC_ALL: "C" } })
}

/** Messages of Git, SSH, and Git hosts about a remote that refuses access or does not exist, or that Git does not trust. */
const refusalPatterns = [
  /Authentication failed/i,
  /could not read (Username|Password)/i,
  /unable to get password from user/i,
  /credential helper .*told us to quit/i,
  /Permission denied/i,
  /Host key verification failed/i,
  // The space keeps a repository URL with this word from matching.
  /certificate /i,
  /repository .*not found/i,
  /does not appear to be a git repository/i,
  // Too many requests (429) is temporary.
  /The requested URL returned error: 4(?!29)\d\d/,
]

/**
 * Checks whether a failed Git command that contacts a remote may succeed when run again: any fatal error, with exit code 128, that is not a recognized refusal.
 *
 * Unrecognized errors count as temporary because the message of a network failure depends on the system and its TLS library, and is missing when the command shared the terminal.
 */
export function isTemporaryGitFailure({ code, stderr }: CommandResult) {
  return code === 128 && !refusalPatterns.some(pattern => pattern.test(stderr))
}

async function readConfig(ctx: Context, key: string) {
  const result = await captureCommand(ctx, "git", ["config", "--get", key])
  return result.code === 0 ? result.stdout.trim() : null
}
