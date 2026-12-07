# Contributing to kerf-cli

Thanks for helping! Small, focused pull requests are easiest to review.

## Setup
```bash
git clone https://github.com/dhanushkumarsivaji/kerf-cli.git
cd kerf-cli
npm ci
npm run lint && npm test && npm run build
```
Node 22 or newer. CI runs on Linux, macOS and Windows with Node 22.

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

**To cut a release:** finish every commit first (version, changelog, workflow). The tag must point at that commit, because the workflow publishes the commit it checks out. Do not push more commits after the tag, and do not start the workflow by hand from a later commit: for 4.0.0 the tag was left one commit behind the build that was published.

```bash
# 1. CHANGELOG.md has ## [x.y.z], package.json is x.y.z, and that is HEAD
git tag v4.0.1
git push origin v4.0.1
```

Pushing the tag (`v4.0.1`) triggers the workflow: lint → test → build → stage on npm → create a GitHub Release from the CHANGELOG section whose heading starts with `## [x.y.z]`. The `NPM_TOKEN` can only stage, so the version is not installable until a maintainer approves it with 2FA (account → Staged Packages, or `npm stage approve`). The workflow skips a version that is already on npm.
