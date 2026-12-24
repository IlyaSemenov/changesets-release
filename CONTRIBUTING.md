# Contributing to changesets-release

This guide covers working on the package; [README.md](README.md) covers using it.

## Setup

Install the tools of `mise.toml` with [mise](https://mise.jdx.dev), then the dependencies:

```sh
mise install
bun install
```

Run a script below with `mise exec -- bun run <script>`, or with `bun run <script>` in a shell where mise is activated.
The tests fail when the first `node` in `PATH` is a mise shim.

## Scripts

- `test`: runs the tests.
- `types`: type-checks the sources and the tests.
- `lint`: lints and formats the code, fixing what it can.
- `build`: builds the package into `dist/`.

## Documentation

- [Agent instructions](AGENTS.md): rules for code, documentation, and checks that every change follows.
- [Architecture](contributing/architecture.md): how a release works, what to preserve when changing it, and the behavior of Changesets, npm, and GitHub that it relies on.
- Conventions:
  - [Documentation](contributing/conventions/documentation.md): where to record knowledge, and how to write each kind of document.
  - [User documentation](contributing/conventions/documentation/user-documentation.md): how to write the package documentation for its users.
  - [Testing](contributing/conventions/testing.md): where to place tests, how to write them, and how to test releases without npm and GitHub.
  - [Supported versions](contributing/conventions/supported-versions.md): how to change the supported versions of Node.js.
- [Decisions](contributing/decisions.md): trade-offs between designs, to weigh before proposing another design.
- [Backlog](backlog.md): work to do, ideas, and questions to research.
- [Changesets](.changeset/README.md): how to describe a user-visible change for its release.
