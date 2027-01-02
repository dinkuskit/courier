# Changesets

Every pull request that changes shipped `@dinkuskit/courier` behavior adds a
changeset file here declaring its SemVer bump (`patch` for bug fixes, `minor`
for features or breaking pre-1.0 changes; `major` is reserved for the 1.0.0
gate). Docs, tests, and CI-only pull requests do not require a version bump.

See `dinkuskit/.github/docs/release-pipeline.md` for the unified release flow.
