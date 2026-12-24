# Supported versions

- Declare the supported versions of Node.js in `engines` of `package.json` and in the Requirements section of [README.md](../../README.md#requirements), and run the built CLI on the minimum version in `.github/workflows/test.yml`; change all three together.
- Use only the APIs of the minimum Node.js version, or check that the runtime has a newer one before calling it: tsdown builds for that version and lowers newer syntax but not newer APIs.
