# Architecture

Publishing from the machine, resuming it, and the publishing workflow finish a release in the same way: `finishRelease` performs the remaining steps, which `inspectRelease` finds when the release commit already exists.
In GitHub mode, the local CLI pushes the release commit and dispatches the workflow instead of calling `finishRelease`.

## Release state

- Derive release progress from Git, npm, and GitHub in `inspectRelease`; do not persist release state.
- Identify a release by its commit: the newest commit whose subject lists exactly the package versions it changes, in any order. Derive package directories from the `package.json` files that Git reports changed; do not discover workspaces.
- Decide that a release is complete only after `inspectRelease` has verified that its tags point to the release commit.
- Delegate versioning, changelog generation, npm publication, and tag creation to the project's own `@changesets/cli` instead of reimplementing them; only create tags that are missing at an existing release commit, as Changesets would.

## Choosing the packages

- Release some of the packages with `--only` around `changeset status` and `changeset version`: hide the changeset files that bump none of the selected packages, leave in a changeset that also bumps other packages only the entries of the selected packages, and after versioning write the entries of the other packages back to its file.
  Add to the selection each package that Changesets releases anyway and that has a pending changeset that requests a version bump for it, and plan again until the selection stops growing.
  Do not use `changeset version --ignore`.
- Find packages outside a release from the tracked `package.json` files, of the work tree or the release commit, and keep those that have the tag of their current version; do not parse `workspaces` or `pnpm-workspace.yaml`.

## Confirmation and checks

- Ask for the release confirmation before `release:check` and the wait for CI, and create the release commit after them, only if the tree and the remote branch have not changed since the confirmation.
- Check CI of the released commit, HEAD before versioning, only in the main release, not in `--resume`.
- Between checks that take at least `presenceTimeout` and a publication, wait for the user with `waitForUser`, so that a missed npm 2FA does not fail a release whose commit is already pushed.
- With `--yes`, confirm only the release, through `confirmRelease`; `toUnattendedContext` fails every other question and makes `waitForUser` return at once, and the run never logs in to npm or GitHub.

## Release commit

- Treat only the changes that versioning may make, matched by `isVersioningChange`, as the release's own: fail before the confirmation on other changes in the staged tree, and never revert other changes.
- Before the release commit, revert versioning changes on any failure, unless the user forces an immediate exit with a second Ctrl+C; after a release commit that matches the confirmed release, point the user to `--resume`. A release commit that does not match must be undone, not resumed.
- Push the release commit before publishing to npm, so that a published version always has its commit on the remote.

## Publishing to npm

- Check the publisher once per run with `assertPublisherAccess`: before the confirmation, or before the push or dispatch in `--resume`.
- Run `assertPublishable` right before every `changeset publish`, not only before the confirmation: Git hooks and `--resume` can change what is published.
- Publish some of the unpublished packages with `changeset publish --no-git-tag` while `withPrivatePackages` marks the others private; do not publish `changeset pack` artifacts, which skip `prepublishOnly`.
- Disable npm provenance only for local publications; in the workflow, let trusted publishing decide.
- Keep the npm trusted publishing rules independent of the CI provider, and put what is specific to GitHub Actions, such as repository URLs and OIDC variables, into its `TrustedPublisher`.

## Publishing from GitHub Actions

- Publish from GitHub Actions by default when HEAD has the publishing workflow, detected by `hasPublishWorkflow`, and from the machine otherwise, unless `--publish` says otherwise; never fall back from one mode to the other, and put `--publish` into the advice to resume when it differs from the default.
- In GitHub mode, publish locally only the first versions of packages that are not on npm yet, which trusted publishing cannot publish: after pushing the release commit, without tags, and before dispatching the workflow, once npm shows them.
- In GitHub mode, end the local run with dispatching the workflow, and treat following the run as a convenience that Ctrl+C stops without failing; never tag or create GitHub Releases locally.
- Run the same `inspectRelease` and `finishRelease` in the publishing workflow through `publishFromWorkflow`; do not implement release steps in the workflow template.
- Never let the workflow check out the `commit` input: its install step runs code of the checkout while the job can publish, and commits of forks are reachable by hash. The workflow runs at `GITHUB_SHA`, finishes only the release of the newest release commit on the remote base branch, and publishes only when `GITHUB_SHA` is that commit, since npm provenance names `GITHUB_SHA`.
- Add new inputs of the publishing workflow as optional, and pass them in `optionalInputs` of `dispatchWorkflow`, so that workflows copied from an older template keep working.
- Never dispatch the workflow while a run of it is in progress, which must be checked again before each retry of the dispatch, and do not publish locally on `--resume` while one is in progress.
- On `--resume`, follow a run in progress only when it is on the base branch and the release commit is the newest one there on the remote, since the success of another run does not prove that the release is finished; without such a run, stop while any run is in progress.

## Unfinished releases

- Keep every step after the release commit idempotent and skipped when `inspectRelease` reports it done, so that `--resume` and the main release run the same `finishRelease`.
- Never treat missing evidence of a publication as proof that nothing was published; abandoning an incomplete release requires the user's confirmation.
- Let a new release skip an incomplete one only when its release commit is pushed, its public versions are on npm, and HEAD has a higher version of each of its packages.

## External commands

- Run subprocesses that ask for input or take long, such as `changeset publish` and `release:check`, through `runCommand`, which shares the terminal in the CLI.
- Retry temporary failures of commands that contact a remote service through `retryCommand`, and only when repeating the command after it has taken effect changes nothing, or the failure shows that it has not taken effect.
- Contact the Git remote only through the functions of `src/git.ts`, which retry `git fetch`, `git ls-remote`, and `git push`; never force a push, so that repeating it is safe.
- Before retrying a failed push, capture the output of `git push --dry-run --no-verify --porcelain` to detect access errors and check whether all refs are up to date. Skip the push when they are, so that the `pre-push` hook does not run again.
- Read GitHub through `captureGitHubRead`, which retries temporary failures.
- Never retry a gh command that may have sent a change, since a dropped connection does not prove that GitHub did not apply it; read the result from GitHub instead.
  Continue the release when GitHub has a published release for the tag, or a run of the publishing workflow on the base branch that was not listed before the dispatch, whoever created them: such a run succeeds only when it has finished the newest release commit of that branch.
  Do not accept a run on another branch, whose workflow file may differ.
- Do not retry `changeset publish`: npm may report a version that it has accepted as missing.

## Behavior of external tools

The design relies on this behavior of the tools and services that a release uses.

### Changesets

- Changesets publishes with pnpm in pnpm projects and with npm otherwise, including Bun; npm publishes `workspace:` and `catalog:` specifiers unchanged.
- `changeset publish` publishes every unpublished version of a public package, not only the versions of the current release.
- `CHANGESETS_OUTPUT` of `changeset publish` reports only `git-tag` events, written after successful publications and for tagged private packages; it does not report failed or skipped publications.
- `changeset status --output` reports `changesets: []` not only for dependents of released packages but also for packages of `fixed` groups and on leaving prerelease mode.
- `changeset status --output` reports the highest version of a `fixed` group as `oldVersion` of its packages; read the version of a package from its manifest.
- Changesets 3 defaults `privatePackages` to `{ version: false, tag: false }`, and a boolean sets both.
- Without `privatePackages.version`, Changesets skips private packages and rejects the config when a package that it does not skip depends on one.

### npm and pnpm

- `publishConfig` in `package.json` overrides npm settings from environment variables, so `NPM_CONFIG_PROVENANCE=false` cannot disable `"provenance": true` there; `assertPublishable` rejects it for a local publication instead.
- pnpm 11+ has its own settings, such as `pnpm_config_*` variables and `registries` in pnpm-workspace.yaml, which `npm config` does not see.
- npm may report a just-published version as missing for several minutes, and then rejects publishing it again as already published.

### npm trusted publishing

- npm trusted publishing identifies the publisher by the filename of the calling workflow, so the publishing workflow is a template that users copy, not a reusable workflow.
- npm configures trusted publishers only for existing packages, generates provenance only from public repositories, and rejects provenance when `repository` of the package points elsewhere.
- A new trusted publisher configuration expires unless it publishes within 2 days, so it cannot be set up right after the first local publication for a later release.
- npm falls back to an npm token when trusted publishing fails.
- `npm whoami` never uses trusted publishing, so its success means a token that npm would fall back to.

### Git and GitHub

- `git ls-remote` lists the peeled `^{}` ref of an annotated tag only when it is requested explicitly.
- Git exits with 128 when it cannot connect to the remote or the remote refuses access; `git push` exits with 1 when the remote or a hook rejects it, and also when the connection drops during an HTTP upload.
- A `workflow_dispatch` run uses the workflow file and `GITHUB_SHA` of the dispatched branch tip; re-running a run keeps its `GITHUB_SHA`.
- `gh workflow run` reads the workflow with a GET request before it requests a run with a POST request, and an error that starts with `Get "https:` comes from that read; other errors, such as of a failed DNS lookup, may not tell which request failed.
- `gh api --jq` prints string results without JSON quotes; select objects to parse the output as JSON.
