import { describe, expect, it } from "bun:test"

import { isTemporaryGitFailure } from "./git"

describe("isTemporaryGitFailure", () => {
  it.each([
    "fatal: unable to access 'https://github.com/owner/repo.git/': LibreSSL SSL_connect: SSL_ERROR_SYSCALL in connection to github.com:443",
    "fatal: unable to access 'https://github.com/owner/repo.git/': Could not resolve host: github.com",
    "fatal: unable to access 'https://github.com/owner/repo.git/': The requested URL returned error: 502",
    "fatal: unable to access 'https://github.com/owner/repo.git/': The requested URL returned error: 429",
    "ssh: connect to host github.com port 22: Operation timed out\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.",
    "fatal: the remote end hung up unexpectedly",
    "fatal: unable to access 'https://github.com/owner/certificate.git/': Failed to connect to github.com port 443",
  ])("accepts %s", stderr => {
    expect(isTemporaryGitFailure({ code: 128, stdout: "", stderr })).toBe(true)
  })

  it.each([
    "fatal: Authentication failed for 'https://github.com/owner/repo.git/'",
    "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
    "fatal: unable to get password from user",
    "fatal: credential helper 'helper' told us to quit",
    "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.",
    "Host key verification failed.\nfatal: Could not read from remote repository.",
    "fatal: unable to access 'https://github.com/owner/repo.git/': SSL certificate problem: unable to get local issuer certificate",
    "remote: Repository not found.\nfatal: repository 'https://github.com/owner/repo.git/' not found",
    "ERROR: Repository not found.\nfatal: Could not read from remote repository.",
    "fatal: '/missing' does not appear to be a git repository\nfatal: Could not read from remote repository.",
    "fatal: unable to access 'https://github.com/owner/repo.git/': The requested URL returned error: 403",
  ])("rejects %s", stderr => {
    expect(isTemporaryGitFailure({ code: 128, stdout: "", stderr })).toBe(false)
  })

  it("rejects a non-fast-forward push", () => {
    const stderr = " ! [rejected] main -> main (fetch first)\nerror: failed to push some refs"
    expect(isTemporaryGitFailure({ code: 1, stdout: "", stderr })).toBe(false)
  })

  it("rejects an interruption", () => {
    expect(isTemporaryGitFailure({ code: null, stdout: "", stderr: "" })).toBe(false)
  })
})
