# Testing

## Placing tests

- Keep focused module tests beside their source: `foo.test.ts` and `foo.type-test.ts` test `foo.ts`.
- Test each behavior at the lowest level that can check it: a helper directly, a module that combines helpers by its own unit tests.
- Keep integration and package-boundary tests in `tests/`.
- Keep static multi-line test inputs and expected outputs, such as Markdown, in files under a `fixtures/` directory next to the tests that use them.
- Give each kind of test a file suffix that tells which script runs it:
  - `*.test.ts`: runtime tests, which the `test` script runs.
  - `*.type-test.ts`: compile-only type tests, which only the `types` script checks.

## Testing releases

- Test release behavior with the fixtures from `tests/fixture.ts`: a temporary repository with a bare Git remote and fake npm, pnpm, and gh from `tests/fake-tool/` on a restricted PATH.
  Never let tests reach the real npm registry or GitHub; extend the fakes for every new npm, pnpm, or gh command.
- Test the publishing workflow with `runWorkflow` of the fixture, which runs `publishFromWorkflow` in a new clone at the dispatched commit.
- The `test` script runs tests concurrently: keep the state of each test in its own fixture, and do not change process-wide state such as `process.env` or the working directory.

## Writing tests

- Keep tests deterministic so a failure repeats on every run.
  Generate random inputs from an explicit seed and print the seed in failure messages so the failing input can be replayed.
- Order the tests of a file and of each `describe` block as the chapters of a description of the contract: the main case first, then its variations, errors, and edge cases.
  Add a new test at its place in this order rather than at the end of its file or block.
- Add a `describe` block where the file gives a reason for it: several APIs or behaviors in one file, or a fixture that belongs to some cases but not all.
  Name such a block after what it covers and keep its fixtures inside it.
- Distinguish several same-kind values by role rather than by order.
  When values differ only by order, number them with digits instead of ordinal words.
