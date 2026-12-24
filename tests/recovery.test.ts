import { describe, expect, it } from "bun:test"

import {
  changeset,
  createFixture,
  createJsonEditCommand,
  expectReleased,
  type Fixture,
  gitConnectionError,
  packageName,
} from "./fixture"

/** Counts `npm publish` attempts that reached the fake registry. */
function countPublishAttempts(fixture: Fixture) {
  return fixture.calls("npm").filter(([command]) => command === "publish").length
}

/** Counts `gh release create` commands. */
function countReleaseCreateCalls(fixture: Fixture) {
  return fixture
    .calls("gh")
    .filter(([group, command]) => group === "release" && command === "create").length
}

/** Runs a release that fails after the release commit, checks that it points to `--resume`, and returns its result. */
async function runInterrupted(fixture: Fixture, message: string) {
  const result = await fixture.run()
  expect(result.error?.message).toContain(message)
  expect(result.error?.message).toContain("run `changesets-release --resume` to finish it")
  expect(fixture.git("log", "-1", "--format=%s")).toBe("Release fixture-package@1.0.1")
  expect(fixture.git("status", "--porcelain")).toBe("")
  return result
}

/** Resumes a release, answering yes, and checks that it completes. */
async function resume(fixture: Fixture) {
  const result = await fixture.run({ resume: true })
  expect(result.error).toBeUndefined()
  expect(result.questions).toEqual(['Finish the release "Release fixture-package@1.0.1"?'])
  expectReleased(fixture, "1.0.1")
  expect(fixture.git("log", "--format=%s").split("\n")).toEqual([
    "Release fixture-package@1.0.1",
    "Initial commit",
  ])
  return result
}

describe("failure after the release commit", () => {
  it("resumes when pushing the release commit fails, before publishing", async () => {
    const fixture = createFixture()
    fixture.rejectPushes("refs/heads/*")
    await runInterrupted(fixture, "`git push origin")
    expect(fixture.remoteGit("log", "-1", "--format=%s", "main")).toBe("Initial commit")
    expect(countPublishAttempts(fixture)).toBe(0)

    fixture.rejectPushes(null)
    await resume(fixture)
  })

  it("resumes when the connection stays down while pushing the release commit", async () => {
    const fixture = createFixture()
    fixture.failGit("push", { count: 5 })
    const result = await runInterrupted(fixture, gitConnectionError)
    // Five attempts: one push followed by four failed dry runs.
    expect(result.output.split("Retrying `git push`")).toHaveLength(5)
    expect(result.error?.message).toMatch(/^`git push --dry-run .*` failed with exit code 128\.\n/)
    expect(countPublishAttempts(fixture)).toBe(0)

    await resume(fixture)
  })

  it("does not keep retrying a push that the remote refuses to authenticate", async () => {
    const fixture = createFixture()
    const error = "fatal: Authentication failed for https://github.com/owner/fixture.git/"
    fixture.failGit("push", { count: 100, error, hidden: true })
    const result = await fixture.run()
    expect(result.error?.message).toContain(error)
    // The release cannot read why the push failed, and the dry run before the next push tells it.
    expect(result.output.split("Retrying `git push`")).toHaveLength(2)
  })

  it("checks npm permissions again on resume", async () => {
    const fixture = createFixture()
    fixture.updateState(state => {
      state.npm.versions[packageName] = ["1.0.0"]
    })
    fixture.rejectPushes("refs/heads/*")
    await runInterrupted(fixture, "`git push origin")
    fixture.rejectPushes(null)
    fixture.updateState(state => {
      state.npm.maintainers[packageName] = ["owner"]
    })
    const result = await fixture.run({ resume: true })
    expect(result.error?.message).toContain(`npm user tester cannot publish ${packageName}.`)
    expect(fixture.remoteGit("log", "-1", "--format=%s", "main")).toBe("Initial commit")
  })

  it("resumes when npm publication fails", async () => {
    const fixture = createFixture()
    fixture.updateState(state => {
      state.npm.publishFailures[packageName] = "before-upload"
    })
    await runInterrupted(fixture, "`changeset publish` failed.")
    expect(fixture.remoteGit("log", "-1", "--format=%s", "main")).toBe(
      "Release fixture-package@1.0.1",
    )
    expect(fixture.git("tag")).toBe("")

    fixture.updateState(state => {
      state.npm.publishFailures = {}
    })
    await resume(fixture)
    expect(fixture.state().npm.publishes).toHaveLength(1)
  })

  it("does not publish again when npm reports a failure after storing the version", async () => {
    const fixture = createFixture()
    fixture.updateState(state => {
      state.npm.publishFailures[packageName] = "after-upload"
    })
    await runInterrupted(fixture, "`changeset publish` failed.")
    expect(fixture.state().npm.versions[packageName]).toEqual(["1.0.1"])

    await resume(fixture)
    expect(countPublishAttempts(fixture)).toBe(1)
  })

  it("does not trust a publication that npm does not show", async () => {
    const fixture = createFixture()
    fixture.updateState(state => {
      state.npm.versions[packageName] = ["1.0.1"]
      state.npm.hidden = [`${packageName}@1.0.1`]
    })
    await runInterrupted(fixture, "npm does not show fixture-package@1.0.1 after")
    expect(fixture.git("tag")).toBe("")

    fixture.updateState(state => {
      state.npm.hidden = []
    })
    await resume(fixture)
  })

  it("resumes when pushing the tag fails after publishing", async () => {
    const fixture = createFixture()
    fixture.rejectPushes("refs/tags/*")
    await runInterrupted(fixture, "`git push --atomic origin refs/tags/v1.0.1:refs/tags/v1.0.1`")
    expect(fixture.state().npm.versions[packageName]).toEqual(["1.0.1"])
    expect(fixture.git("rev-parse", "v1.0.1^{commit}")).toBe(fixture.git("rev-parse", "HEAD"))

    fixture.rejectPushes(null)
    await resume(fixture)
    expect(countPublishAttempts(fixture)).toBe(1)
  })

  it("resumes when creating the GitHub Release fails", async () => {
    const fixture = createFixture()
    fixture.updateState(state => {
      state.gh.createFailure = "before-creation"
    })
    await runInterrupted(fixture, "HTTP 502")
    expect(fixture.remoteGit("tag")).toBe("v1.0.1")

    fixture.updateState(state => {
      state.gh.createFailure = null
    })
    const result = await resume(fixture)
    expect(result.output).not.toContain("Pushing")
    expect(countPublishAttempts(fixture)).toBe(1)
  })

  it("finishes the release when GitHub creates the GitHub Release but the connection drops", async () => {
    const fixture = createFixture()
    fixture.updateState(state => {
      state.gh.createFailure = "after-creation"
    })
    const result = await fixture.run()
    expect(result.error).toBeUndefined()
    expect(result.output).toContain("GitHub lists a published release for v1.0.1.")
    expectReleased(fixture, "1.0.1")
    expect(countReleaseCreateCalls(fixture)).toBe(1)
  })

  it("reports the failed creation of the GitHub Release when it cannot check the result", async () => {
    const fixture = createFixture()
    // The release queries GitHub Releases only to check the result.
    fixture.updateState(state => {
      state.gh.createFailure = "after-creation"
      state.gh.apiFailures.push({ endpoint: "graphql", after: 0, count: 100, error: "no-access" })
    })
    const interrupted = await runInterrupted(fixture, "`gh release create v1.0.1")
    expect(interrupted.output).toContain("Resource not accessible by personal access token")

    fixture.updateState(state => {
      state.gh.apiFailures = []
    })
    const result = await fixture.run({ resume: true })
    expect(result.error).toBeUndefined()
    expect(result.output).toContain("is completely released")
    expectReleased(fixture, "1.0.1")
    expect(countReleaseCreateCalls(fixture)).toBe(1)
  })

  it("reports a draft found after the creation of the GitHub Release failed", async () => {
    const fixture = createFixture()
    fixture.updateState(state => {
      state.gh.createFailure = "before-creation"
      state.gh.releases.push({
        tag: "v1.0.1",
        title: "v1.0.1",
        notes: "",
        prerelease: false,
        draft: true,
      })
    })
    const result = await runInterrupted(fixture, "HTTP 502")
    expect(result.output).toContain("GitHub lists only a draft for v1.0.1.")
  })

  it("reports the failed creation of the GitHub Release on Ctrl+C while checking the result", async () => {
    const fixture = createFixture()
    // HEAD gets a passed CI check, so that the release does not wait for GitHub to create checks.
    fixture.updateState(state => {
      state.gh.checkRuns[fixture.git("rev-parse", "HEAD")] = [
        { name: "test", conclusion: "success" },
      ]
      state.gh.createFailure = "after-creation"
      state.gh.apiFailures.push({ endpoint: "graphql", after: 0, count: 100, error: "network" })
    })
    const result = await fixture.run({}, { abortOnLog: "Retrying a GitHub request" })
    expect(result.output).toContain("Stopped checking the release.")
    expect(result.error?.message).toContain("`gh release create v1.0.1")
    expect(result.error?.message).toContain("run `changesets-release --resume` to finish it")
  })

  describe("resume after later commits", () => {
    it("advises to publish from a release commit already on the remote branch", async () => {
      const fixture = createFixture()
      fixture.updateState(state => {
        state.npm.publishFailures[packageName] = "before-upload"
      })
      await runInterrupted(fixture, "`changeset publish` failed.")
      const release = fixture.git("rev-parse", "HEAD")
      fixture.git("commit", "--quiet", "--allow-empty", "--message", "Later change")
      expect(fixture.remoteGit("rev-parse", "main")).toBe(release)
      const result = await fixture.run({ resume: true })
      expect(result.error?.message).toBe(
        `npm does not show every version of "Release ${packageName}@1.0.1", and HEAD has moved past its release commit ${release.slice(0, 7)}. If they were just published, wait a few minutes and resume; otherwise publish them from the release commit manually.`,
      )
    })

    it("advises to push a release commit missing from the remote branch and resume", async () => {
      const fixture = createFixture()
      fixture.rejectPushes("refs/heads/*")
      await runInterrupted(fixture, "`git push origin")
      fixture.rejectPushes(null)
      const release = fixture.git("rev-parse", "HEAD")
      fixture.git("commit", "--quiet", "--allow-empty", "--message", "Later change")
      const result = await fixture.run({ resume: true })
      expect(result.error?.message).toBe(
        `npm does not show every version of "Release ${packageName}@1.0.1", and HEAD has moved past its release commit ${release.slice(0, 7)}, which is not on origin/main. Push it with \`git push origin ${release}:refs/heads/main\` and run \`changesets-release --resume\`.`,
      )
      expect(countPublishAttempts(fixture)).toBe(0)

      fixture.git("push", "--quiet", "origin", `${release}:refs/heads/main`)
      expect(fixture.remoteGit("rev-parse", "main")).toBe(release)
      expect((await fixture.run({ resume: true })).error?.message).toContain(
        "otherwise publish them from the release commit manually.",
      )
    })
  })

  it("creates a missing GitHub Release after later commits", async () => {
    const fixture = createFixture()
    fixture.updateState(state => {
      state.gh.createFailure = "before-creation"
    })
    await runInterrupted(fixture, "HTTP 502")
    const notes = fixture.read("CHANGELOG.md")
    fixture.write("CHANGELOG.md", "# Rewritten\n")
    fixture.git("commit", "--quiet", "--all", "--message", "Later change")
    fixture.git("push", "--quiet")

    fixture.updateState(state => {
      state.gh.createFailure = null
    })
    const result = await fixture.run({ resume: true })
    expect(result.error).toBeUndefined()
    expect(fixture.state().gh.releases[0]!.notes).toBe(
      notes.slice(notes.indexOf("### Patch Changes")).trim(),
    )
  })

  it("stops when a Git hook changes the release commit", async () => {
    const fixture = createFixture()
    fixture.installHook(
      "pre-commit",
      `${createJsonEditCommand("package.json", { version: "9.9.9" })}\ngit add package.json`,
    )
    const result = await fixture.run()
    expect(result.error?.message).toContain(
      "The release commit does not match the confirmed release",
    )
    expect(fixture.remoteGit("log", "-1", "--format=%s", "main")).toBe("Initial commit")
    expect(countPublishAttempts(fixture)).toBe(0)
  })

  it("runs release:check before publishing on resume", async () => {
    const fixture = createFixture({ packageJson: { scripts: { "release:check": "exit 0" } } })
    fixture.updateState(state => {
      state.npm.publishFailures[packageName] = "before-upload"
    })
    await runInterrupted(fixture, "`changeset publish` failed.")
    fixture.updateState(state => {
      state.npm.publishFailures = {}
    })
    const result = await resume(fixture)
    expect(result.output.indexOf("$ bun run release:check")).toBeLessThan(
      result.output.indexOf("$ node_modules/.bin/changeset publish"),
    )
  })

  it("waits for the user between release:check and publishing on resume", async () => {
    const fixture = createFixture({ packageJson: { scripts: { "release:check": "exit 0" } } })
    fixture.updateState(state => {
      state.npm.publishFailures[packageName] = "before-upload"
    })
    await runInterrupted(fixture, "`changeset publish` failed.")
    fixture.updateState(state => {
      state.npm.publishFailures = {}
    })
    let published: unknown
    const result = await fixture.run(
      { resume: true },
      {
        waitForUser: () => {
          published = fixture.state().npm.publishes.length
          return true
        },
      },
    )
    expect(result.error).toBeUndefined()
    expect(result.waits).toHaveLength(1)
    expect(result.waits[0]).toContain(`Press Enter to publish ${packageName}@1.0.1 as`)
    expect(published).toBe(0)
    expectReleased(fixture, "1.0.1")
  })

  it("stays resumable when the user cancels the wait on resume", async () => {
    const fixture = createFixture()
    fixture.updateState(state => {
      state.npm.publishFailures[packageName] = "before-upload"
    })
    await runInterrupted(fixture, "`changeset publish` failed.")
    fixture.updateState(state => {
      state.npm.publishFailures = {}
    })
    const result = await fixture.run({ resume: true }, { waitForUser: () => false })
    expect(result.error?.message).toContain("Release cancelled.")
    expect(result.error?.message).toContain("run `changesets-release --resume` to finish it")
    expect(fixture.state().npm.publishes).toEqual([])
    await resume(fixture)
  })

  it("does not wait for the user on resume when nothing is left to publish", async () => {
    const fixture = createFixture()
    fixture.rejectPushes("refs/tags/*")
    await runInterrupted(fixture, "rejected")
    fixture.rejectPushes(null)
    const result = await fixture.run({ resume: true }, { waitForUser: () => true })
    expect(result.error).toBeUndefined()
    expect(result.waits).toEqual([])
    expectReleased(fixture, "1.0.1")
  })

  it("does not publish on resume when release:check fails", async () => {
    const fixture = createFixture({
      packageJson: {
        scripts: { "release:check": `node -e "process.exit(process.env.FAIL_CHECK ? 1 : 0)"` },
      },
    })
    fixture.updateState(state => {
      state.npm.publishFailures[packageName] = "before-upload"
    })
    await runInterrupted(fixture, "`changeset publish` failed.")
    fixture.updateState(state => {
      state.npm.publishFailures = {}
    })
    fixture.env.FAIL_CHECK = "1"

    const result = await fixture.run({ resume: true })
    expect(result.error?.message).toContain("`bun run release:check` failed")
    expect(countPublishAttempts(fixture)).toBe(1)
    expect(fixture.state().npm.publishes).toEqual([])
    expect(fixture.git("status", "--porcelain", "--untracked-files=all")).toBe("")
  })

  it("does not publish on resume and leaves unstaged the files that release:check adds", async () => {
    const fixture = createFixture({
      packageJson: {
        scripts: {
          "release:check": `node -e "if (process.env.WRITE_FILE) require('fs').writeFileSync('generated.txt', '')"`,
        },
      },
    })
    fixture.updateState(state => {
      state.npm.publishFailures[packageName] = "before-upload"
    })
    await runInterrupted(fixture, "`changeset publish` failed.")
    fixture.updateState(state => {
      state.npm.publishFailures = {}
    })
    fixture.env.WRITE_FILE = "1"

    const result = await fixture.run({ resume: true })
    expect(result.error?.message).toContain("release:check changed files:\n  - generated.txt")
    expect(fixture.state().npm.publishes).toEqual([])
    expect(fixture.git("status", "--porcelain", "--untracked-files=all")).toBe("?? generated.txt")
  })

  it("does not publish on resume and leaves unstaged a file that another process adds during the confirmation", async () => {
    const fixture = createFixture({ packageJson: { scripts: { "release:check": "exit 0" } } })
    fixture.updateState(state => {
      state.npm.publishFailures[packageName] = "before-upload"
    })
    await runInterrupted(fixture, "`changeset publish` failed.")
    fixture.updateState(state => {
      state.npm.publishFailures = {}
    })

    const result = await fixture.run(
      { resume: true },
      {
        confirm: () => {
          fixture.write("agent.txt", "agent")
          return true
        },
      },
    )
    expect(result.error?.message).toContain("- agent.txt")
    expect(fixture.state().npm.publishes).toEqual([])
    expect(fixture.git("status", "--porcelain", "--untracked-files=all")).toBe("?? agent.txt")
  })

  it("keeps a changeset that another process adds while release:check runs on resume", async () => {
    const fixture = createFixture({
      packageJson: {
        scripts: {
          "release:check": `node -e "if (process.env.FAIL_CHECK) { require('fs').writeFileSync('.changeset/next.md', 'next'); process.exit(1) }"`,
        },
      },
    })
    fixture.updateState(state => {
      state.npm.publishFailures[packageName] = "before-upload"
    })
    await runInterrupted(fixture, "`changeset publish` failed.")
    fixture.updateState(state => {
      state.npm.publishFailures = {}
    })
    fixture.env.FAIL_CHECK = "1"

    const result = await fixture.run({ resume: true })
    expect(result.error?.message).toContain("`bun run release:check` failed")
    expect(fixture.read(".changeset/next.md")).toBe("next")
  })

  it("asks to resume before starting another release", async () => {
    const fixture = createFixture()
    fixture.rejectPushes("refs/tags/*")
    await runInterrupted(fixture, "rejected")
    fixture.write(".changeset/next.md", `---\n"${packageName}": minor\n---\n\nAdd a feature.\n`)
    fixture.git("add", "--all")
    fixture.git("commit", "--quiet", "--message", "Add changeset")

    const result = await fixture.run()
    expect(result.error?.message).toContain(
      'The release "Release fixture-package@1.0.1" is incomplete:',
    )
    expect(result.error?.message).toContain("Run `changesets-release --resume` to finish it.")
    expect(result.questions).toEqual([])
  })
})

describe("superseded release", () => {
  /** Commits a manual version bump and a pending changeset. */
  function commitVersionBump(fixture: Fixture, version: string) {
    fixture.write(
      "package.json",
      JSON.stringify({ ...JSON.parse(fixture.read("package.json")), version }),
    )
    fixture.write(".changeset/next.md", changeset("patch", "Fix another bug."))
    fixture.git("add", "--all")
    fixture.git("commit", "--quiet", "--message", `Version ${version}`)
    fixture.git("push", "--quiet")
  }

  it("does not block a new release when HEAD has a higher version", async () => {
    const fixture = createFixture()
    fixture.rejectPushes("refs/tags/*")
    await runInterrupted(fixture, "rejected")
    fixture.rejectPushes(null)
    commitVersionBump(fixture, "1.0.5")

    const result = await fixture.run()
    expect(result.error).toBeUndefined()
    expect(result.questions).toEqual([`Release ${packageName}@1.0.6?`])
    expectReleased(fixture, "1.0.6")
  })

  it("ignores a lower version of a nested manifest with the same name", async () => {
    const fixture = createFixture()
    fixture.rejectPushes("refs/tags/*")
    await runInterrupted(fixture, "rejected")
    fixture.rejectPushes(null)
    fixture.write(
      "tests/fixture/package.json",
      JSON.stringify({ name: packageName, version: "1.0.0" }),
    )
    commitVersionBump(fixture, "1.0.5")

    const result = await fixture.run()
    expect(result.error).toBeUndefined()
    expectReleased(fixture, "1.0.6")
  })

  it("blocks a new release when only a nested manifest with the same name has a higher version", async () => {
    const fixture = createFixture()
    fixture.rejectPushes("refs/tags/*")
    await runInterrupted(fixture, "rejected")
    fixture.rejectPushes(null)
    fixture.write(
      "tests/fixture/package.json",
      JSON.stringify({ name: packageName, version: "9.0.0" }),
    )
    fixture.git("add", "--all")
    fixture.git("commit", "--quiet", "--message", "Add a test fixture")
    fixture.git("push", "--quiet")

    const result = await fixture.run()
    expect(result.error?.message).toContain(
      'The release "Release fixture-package@1.0.1" is incomplete:',
    )
    expect(result.questions).toEqual([])
  })

  it("blocks a new release when a nested manifest keeps the name of a renamed package", async () => {
    const fixture = createFixture()
    fixture.rejectPushes("refs/tags/*")
    await runInterrupted(fixture, "rejected")
    fixture.rejectPushes(null)
    fixture.write(
      "tests/fixture/package.json",
      JSON.stringify({ name: packageName, version: "9.0.0" }),
    )
    fixture.write(
      "package.json",
      JSON.stringify({ ...JSON.parse(fixture.read("package.json")), name: "replacement" }),
    )
    fixture.git("add", "--all")
    fixture.git("commit", "--quiet", "--message", "Rename the package")
    fixture.git("push", "--quiet")

    const result = await fixture.run()
    expect(result.error?.message).toContain(
      'The release "Release fixture-package@1.0.1" is incomplete:',
    )
    expect(result.questions).toEqual([])
  })

  it("can still be resumed", async () => {
    const fixture = createFixture()
    fixture.rejectPushes("refs/tags/*")
    await runInterrupted(fixture, "rejected")
    fixture.rejectPushes(null)
    commitVersionBump(fixture, "1.0.5")

    const result = await fixture.run({ resume: true })
    expect(result.error).toBeUndefined()
    expect(result.questions).toEqual(['Finish the release "Release fixture-package@1.0.1"?'])
    expect(fixture.remoteGit("rev-parse", "v1.0.1^{commit}")).toBe(
      fixture.git("rev-parse", "HEAD~1"),
    )
  })

  it("asks to abandon a release whose version is not on npm", async () => {
    const fixture = createFixture()
    fixture.updateState(state => {
      state.npm.publishFailures[packageName] = "before-upload"
    })
    await runInterrupted(fixture, "`changeset publish` failed.")
    fixture.updateState(state => {
      state.npm.publishFailures = {}
    })
    commitVersionBump(fixture, "1.0.5")

    const result = await fixture.run({}, { confirm: false })
    expect(result.error?.message).toBe("Release cancelled.")
    expect(result.questions).toEqual(['Abandon the release "Release fixture-package@1.0.1"?'])
  })
})

describe("abandoned release", () => {
  /** Creates a fixture whose release failed to publish and whose release commit was reverted. */
  async function createRevertedRelease() {
    const fixture = createFixture()
    fixture.updateState(state => {
      state.npm.publishFailures[packageName] = "before-upload"
    })
    await runInterrupted(fixture, "`changeset publish` failed.")
    fixture.updateState(state => {
      state.npm.publishFailures = {}
    })
    fixture.git("revert", "--no-edit", "HEAD")
    fixture.git("push", "--quiet")
    return fixture
  }

  it("is not abandoned without confirmation", async () => {
    const fixture = await createRevertedRelease()
    const head = fixture.git("rev-parse", "HEAD")
    const result = await fixture.run({}, { confirm: false })
    expect(result.error?.message).toBe("Release cancelled.")
    expect(result.questions).toEqual(['Abandon the release "Release fixture-package@1.0.1"?'])
    expect(result.output).toContain("npm may hide a version it has just accepted")
    expect(fixture.git("rev-parse", "HEAD")).toBe(head)
  })

  it("is not abandoned with --yes", async () => {
    const fixture = await createRevertedRelease()
    const head = fixture.git("rev-parse", "HEAD")
    const result = await fixture.run({ yes: true })
    expect(result.error?.message).toBe(
      'Abandon the release "Release fixture-package@1.0.1"? --yes confirms only the release; run without --yes to answer this question.',
    )
    expect(result.questions).toEqual([])
    expect(fixture.git("rev-parse", "HEAD")).toBe(head)
  })

  it.each([
    [{}, "A release would ask whether to abandon it."],
    [
      { yes: true },
      "With --yes, a new release would stop, since abandoning the incomplete release needs your answer.",
    ],
  ])("previews the abandonment in a dry run with %p", async (options, message) => {
    const fixture = await createRevertedRelease()
    const result = await fixture.run({ ...options, dryRun: true })
    expect(result.error).toBeUndefined()
    expect(result.questions).toEqual([])
    expect(result.output).toContain(message)
  })

  it("lets a new release start once abandoned", async () => {
    const fixture = await createRevertedRelease()
    const result = await fixture.run()
    expect(result.error).toBeUndefined()
    expect(result.questions).toEqual([
      'Abandon the release "Release fixture-package@1.0.1"?',
      `Release ${packageName}@1.0.1?`,
    ])
    expectReleased(fixture, "1.0.1")
  })

  it("does not offer abandonment once anything is published", async () => {
    const fixture = createFixture()
    fixture.rejectPushes("refs/tags/*")
    await runInterrupted(fixture, "rejected")
    fixture.rejectPushes(null)
    fixture.git("revert", "--no-edit", "HEAD")
    fixture.git("push", "--quiet")
    const result = await fixture.run()
    expect(result.error?.message).toContain(
      'The release "Release fixture-package@1.0.1" is incomplete:',
    )
    expect(result.questions).toEqual([])
  })
})

describe("resume", () => {
  it("reports a complete release without changes", async () => {
    const fixture = createFixture()
    expect((await fixture.run()).error).toBeUndefined()
    const calls = fixture.calls("gh").length

    const result = await fixture.run({ resume: true })
    expect(result.error).toBeUndefined()
    expect(result.output).toContain('"Release fixture-package@1.0.1" is completely released.')
    expect(result.questions).toEqual([])
    expect(countPublishAttempts(fixture)).toBe(1)
    expect(fixture.calls("gh").filter(([command]) => command === "release")).toHaveLength(1)
    expect(fixture.calls("gh").length).toBeGreaterThan(calls)
  })

  it("fails without a release commit", async () => {
    const fixture = createFixture()
    const result = await fixture.run({ resume: true })
    expect(result.error?.message).toContain("Nothing to resume: no release commit found.")
  })

  it("finishes the release without asking with --yes", async () => {
    const fixture = createFixture()
    fixture.updateState(state => {
      state.gh.createFailure = "before-creation"
    })
    await runInterrupted(fixture, "HTTP 502")
    fixture.updateState(state => {
      state.gh.createFailure = null
    })
    const result = await fixture.run({ resume: true, yes: true })
    expect(result.error).toBeUndefined()
    expect(result.questions).toEqual([])
    expect(result.output).toContain(
      '✔ Finish the release "Release fixture-package@1.0.1"? Confirmed with --yes.',
    )
    expectReleased(fixture, "1.0.1")
  })

  it("shows the remaining steps in a dry run", async () => {
    const fixture = createFixture()
    fixture.updateState(state => {
      state.gh.createFailure = "before-creation"
    })
    await runInterrupted(fixture, "HTTP 502")

    const result = await fixture.run({ resume: true, dryRun: true })
    expect(result.error).toBeUndefined()
    expect(result.output).toContain("✔ Tag v1.0.1 pushed")
    expect(result.output).toContain("✘ GitHub Release v1.0.1 created")
    expect(result.output).toContain("Dry run: nothing was changed.")
    expect(result.questions).toEqual([])
    expect(fixture.state().gh.releases).toEqual([])
  })

  it("stops at a draft GitHub Release", async () => {
    const fixture = createFixture()
    fixture.updateState(state => {
      state.gh.createFailure = "before-creation"
    })
    await runInterrupted(fixture, "HTTP 502")
    fixture.updateState(state => {
      state.gh.createFailure = null
      state.gh.releases.push({
        tag: "v1.0.1",
        title: "v1.0.1",
        notes: "",
        prerelease: false,
        draft: true,
      })
    })
    const result = await fixture.run({ resume: true })
    expect(result.error?.message).toContain("The GitHub Release v1.0.1 is a draft.")
    expect(result.questions).toEqual([])
  })

  it("does not consider a release complete when its tag points to another commit", async () => {
    const fixture = createFixture()
    expect((await fixture.run()).error).toBeUndefined()
    fixture.remoteGit("tag", "--force", "v1.0.1", "HEAD~1")

    for (const options of [{ resume: true }, {}]) {
      const result = await fixture.run(options)
      expect(result.error?.message).toContain("Remote tag v1.0.1 points to")
    }
  })

  it("stops when the remote tag points to another commit", async () => {
    const fixture = createFixture()
    fixture.updateState(state => {
      state.npm.publishFailures[packageName] = "before-upload"
    })
    await runInterrupted(fixture, "`changeset publish` failed.")
    fixture.git("tag", "v1.0.1", "HEAD~1")
    fixture.git("push", "--quiet", "origin", "v1.0.1")
    fixture.git("tag", "--delete", "v1.0.1")

    fixture.updateState(state => {
      state.npm.publishFailures = {}
    })
    const result = await fixture.run({ resume: true })
    expect(result.error?.message).toContain("Remote tag v1.0.1 points to")
    expect(result.questions).toEqual([])
    expect(countPublishAttempts(fixture)).toBe(1)
  })
})
