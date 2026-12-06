---
name: deliver
description: "Take a feature, bug fix, or GitHub issue from prompt to a reviewed, green PR with live end-to-end proof. Use for /deliver or 'deliver this'."
disable-model-invocation: true
---

# Deliver

The prompt names the work: a feature, a bug, or a GitHub issue. Run these steps in order. Each step ends on its **done** line. Paths are relative to the repo root.

## 1. Read the work

If the prompt points to an issue, read it (`gh issue view <n> --comments`, and see `docs/agents/issue-tracker.md`). Don't offer a grilling session: if the prompt asks for one, run the `grilling` skill before going on; otherwise go straight to implementation.

**Done:** you know the goal, and any grilling session the prompt asked for has ended.

## 2. Implement in poteto mode

Read `.agents/skills/poteto-mode/SKILL.md` in full and follow it for the rest of this skill, routing to the playbook that fits (Feature, Bug fix, and so on). It is invocation-only, so read the file directly; a skill tool call will not load it. Work on a branch, never the default branch.

**Done:** the draft implementation is committed, and the repo's local checks pass (`.github/workflows/checks.yml` lists them).

## 3. Push and open the PR

Push the branch and open a **ready-for-review** PR (not a draft), so that `.github/workflows/claude-review.yml` runs; it triggers only on opened, reopened, or ready-for-review. Write the body with `## Why` (the goal and any decisions from grilling) and `## What`. If an issue drove the work, add `Closes #<n>`.

**Done:** the PR URL exists and both workflows have started.

## 4. Fix CI

Watch the checks (`gh pr checks <pr> --watch`). For each failure, read the log (`gh run view <run-id> --log-failed`), fix the root cause, push, and watch again.

**Done:** every check in `checks.yml` is green on the PR's head commit.

## 5. One pass of Claude code review

Wait for the `claude-review` check to finish, then read its summary comment and inline comments (`gh pr view <pr> --comments`, `gh api repos/{owner}/{repo}/pulls/<pr>/comments`). Judge each finding on its merits: fix the real ones, and reply on the PR to each one you decline with the reason. Pushing fixes does not retrigger the review, so this is the one pass. If the check fails to run (a missing secret, a fork), run your harness's local review on the branch instead (`/code-review` in Claude Code) and say so in the report.

**Done:** every review finding is fixed or answered, and CI is green again after the fixes.

## 6. Prove it end to end

Run the real system with no mocks, stubs, or fixtures standing in for the code under change. Prove two paths:

- **Happy path**: the behaviour the prompt asked for.
- **One error case**: a realistic bad input or failure, and the behaviour the code gives for it.

Capture the evidence by kind:

- **UI**: live screenshots of the running app, one per path, showing the result on screen.
- **Non-UI**: the exact command, its verbatim output, and the state change it caused (a file, a database row, an API response, before and after).

Post the evidence as a `## Proof` comment on the PR. For screenshots, put the images in your final report to the user, and describe each one in the PR comment.

**Done:** both paths are proven on the PR's head commit, and the proof comment is posted.

## Report

End with the PR URL, the CI state, the review findings and what you did about each, and the proof for both paths.
