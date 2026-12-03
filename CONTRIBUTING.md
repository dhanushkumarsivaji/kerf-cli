# Contributing to kerf-cli

Thanks for helping! Small, focused pull requests are easiest to review.

## Setup
```bash
git clone https://github.com/dhanushkumarsivaji/kerf-cli.git
cd kerf-cli
npm ci
npm run lint && npm test && npm run build
```
Node 20 or newer. CI runs on Linux, macOS and Windows with Node 20 and 22.

## Making a change
1. Open an issue first for anything larger than a bug fix, so we can agree on the approach.
2. Add or update vitest tests in `tests/`. Hook and guard changes need a test through `runHook`.
3. Update README.md, CHANGELOG.md (under **Unreleased**) and ARCHITECTURE.md in the same pull request.
4. `npm run lint`, `npm test`, `npm run build` and `npm run test:bench` must pass.

## Conventions
- TypeScript, ESM, named exports, Day.js for dates, exact dependency versions.
- Error messages say what to do next ("Run `kerf sync` first").
- New runtime dependencies need a maintainer's OK: the hook path must stay fast.
- Model prices: cite the provider's official pricing page in the pull request.

## Commit messages
Conventional commits, e.g. `fix(hooks): fail open when the index is corrupt`.

## Releasing (maintainers only)

kerf publishes to npm automatically via GitHub Actions — no manual `npm publish`.

**One-time setup:** create an npm Automation token at npmjs.com → Access Tokens, then add it as `NPM_TOKEN` in the GitHub repo's Settings → Secrets and variables → Actions.

**To cut a release:**

```bash
# 1. Update CHANGELOG.md, then bump the version (this also creates a git tag)
npm version 4.0.0 -m "release: v%s"

# 2. Push the commit and the tag
git push && git push --tags
```

Pushing the tag (`v4.0.0`) triggers the workflow: lint → test → build → publish to npm → create GitHub Release with CHANGELOG notes. The workflow is idempotent — if that version is already on npm it skips rather than failing.
