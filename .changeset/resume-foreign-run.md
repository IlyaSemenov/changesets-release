---
"changesets-release": patch
---

Fix `--resume` reporting success after waiting for a publishing workflow run that could not finish the release, such as a run on another branch or for a newer release.
