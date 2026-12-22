# Repository agent entry

Read [`md/INDEX.md`](md/INDEX.md) for the repository documentation map and applicable contributor guidance. Follow the package's existing conventions and the checks enforced by [CI](.github/workflows/ci.yml). The repository owner picks the agent model and effort for each task; do not add model or effort assignments here.

`CLAUDE.md` only imports this file. Edit the rules here, never there.

This repository is public. Keep private infrastructure details, private repository content and third-party product names out of code, commits, pull requests and screenshots.

## Working rules

The list of commands to run before sending a change in [CONTRIBUTING.md](CONTRIBUTING.md) is for external contributors. Agents follow the rules below.

### Scope
- Do only the requested work. Do not fix unrelated problems you notice; list them at the end of the pull request description under "Out of scope findings".
- One exception: a flaky test or CI warning in your own pull request's run blocks its merge, so fixing it is in scope. Put that fix in a separate commit.

### Tests
- While coding, run only the tests your change affects: `npm run build && node scripts/run-tests.mjs tests/<file>.test.mjs` for unit tests and `npm run test:browser -- tests/browser/<file>.spec.ts` for browser specs. If you cannot tell what a change affects, run the wider set.
- Push finished work rather than every small commit. The full CI gate runs once, on the final state of the pull request; do not also run the full gate locally.
- When something fails, rerun only what failed until it passes. Do not rerun tests that already passed unless code they cover has changed.
- Check as often as needed for hard-to-reproduce bugs and for risky changes: data integrity, concurrency, security and migrations.
- On governed workstations nothing is built or tested locally. There, the pull request CI is also the affected-test run; it already selects browser specs by changed files.

### Merge gate
- A pull request is not ready to merge while its CI run contains a flaky test (one that passed only on retry) or a warning. Fix the root cause first.
- Never skip, quarantine or loosen a test, and never re-trigger CI just to turn it green.

### Performance work
- Measure before changing anything, in an environment where running it is allowed. Keep the change only if it is clearly faster than the measurement noise and the affected tests pass; otherwise revert it and report the numbers.
- Put the before and after values in the pull request, with the command, the environment and the number of runs.

### Rendering and interaction work
- Check the result with before and after screenshots of the harness page and attach them to the pull request.
- Do at most two visual review rounds. List whatever remains after the second round in the pull request instead of starting a third.

### Verifying claims
- Treat another agent's statement ("fixed", "tests pass", "this is the root cause") as a claim, not as evidence. Check it against the code, the diff, the CI log or your own reproduction before building on it. A CI log for the same commit is enough; it does not require a rerun.

## Pull requests

Use the repository [pull request template](.github/PULL_REQUEST_TEMPLATE.md). CI runs on GitHub-hosted Ubuntu runners; rely on the required PR checks rather than running builds or tests on governed workstations.
