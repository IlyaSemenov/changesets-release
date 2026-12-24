# changesets-release Agent Guide

## Overview

changesets-release is a CLI that releases a Changesets repository, a single package or a monorepo, from the terminal: it versions the packages and pushes the release commit, then publishes them to npm, pushes the tags, and creates GitHub Releases, either itself or through the publishing workflow on GitHub Actions, which runs `changesets-release ci <commit>` with npm trusted publishing.
In GitHub mode, the local CLI publishes the first version of each new package before dispatching the workflow.

Read [README.md](README.md) completely before changing the command-line interface, package behavior, supported runtimes, or user documentation.

Before starting a task, find the documents that cover it in the [project documentation](CONTRIBUTING.md#documentation) and read them.
Read the [architecture](contributing/architecture.md) before changing how a release works.

## Scope

- Keep production code in `src/`.
- Write `src/` for Node.js with `node:` APIs only: users run the CLI with `npx`, while Bun only runs the tests.
- Do not add runtime dependencies.
- Treat the command-line options, the `ci` command, the release commit subject `Release a@1.0.0, b@2.0.0`, the Changesets tag formats, the `release:check` script, the publishing workflow file `.github/workflows/publish.yml` with its `commit` and `versions` inputs and the workflow template in README.md, and supported runtimes as public contracts.
- Name a directory of one concept in the singular, such as `parser/`, and a directory of like items in the plural, such as `rules/`.

## Design

- With every change, look for refactorings that reduce the complexity of the code it touches, such as duplicated logic or a concept spread over several modules.
  Make those that ease the change, and propose the others in the final report, listed apart from its fixes.
- Before adding a helper, search for an existing one that does the same.
- Give a domain rule or contract a function of its own at its first use, such as how a cache key is built or which values an option accepts, so that the next use finds it; move such a function to a module of its own when several modules use it.
  Do not extract code that only looks alike.
- Split a module when it holds several distinct concepts that read better apart.
- Do not reshape existing code for an item of the backlog before its work starts.
  When a change introduces a concept that an item of the backlog will extend, such as an option set or an event type, name and shape it for that item too.

## Refactoring

- When moving or splitting code, move its tests to follow it.

## Tests

- Before adding or moving a test, read the [testing conventions](contributing/conventions/testing.md).

## Documentation

- When a change makes a statement in a document false or produces knowledge that would change what its reader decides, update the document that owns it, as the [documentation conventions](contributing/conventions/documentation.md) describe.
  Fix a false statement rather than add an explanation next to it.
- Mention a rejected alternative only as a one-clause reason or in a [decision](contributing/conventions/documentation.md#decisions).
- Before changing a design that a decision records, read the decision and update it in the same change.
- Record deferred work as a [backlog item](contributing/conventions/documentation/backlog.md); when the [backlog](backlog.md) has an item for the task, update the item in the same change.
- Add JSDoc to every exported declaration and to internal helpers whose contract, inputs, output, or failure behavior is not obvious.
- Add inline comments beside every non-obvious invariant, algorithmic choice, safety constraint, and intentionally limited behavior.
- Update nearby JSDoc and inline comments whenever the documented code changes, and remove comments that no longer apply.
- Write public README and JSDoc text for package users who do not know the implementation.
- Do not narrate self-evident syntax or restate what a name already communicates.
- Describe a default only when readers need it to make a decision or avoid surprising behavior.
- Use One Sentence Per Line for connected prose, including JSDoc and code comments: do not wrap a sentence across lines.
- Keep semantically connected explanations as prose paragraphs, and use lists for separate assertions.
- Link a file of another repository by a tag or a commit, such as of the version you checked, never by a branch such as `main`, whose file changes.
  Link the description of a library as a whole, such as its README, without a version.

## Changesets

- Add changesets as [.changeset/README.md](.changeset/README.md) describes.
- Do not start a commit subject with `Release `: the test workflow skips such commits as release commits.

## Checks

- Run `bun dedupe` after changing dependencies: the test workflow fails when `bun.lock` has duplicate versions.
- Run the `types` script when types or TypeScript configuration change.
- Run the `test` script when behavior changes.
- Run the `build` script when the CLI entry point, bundling, or supported runtimes change.
