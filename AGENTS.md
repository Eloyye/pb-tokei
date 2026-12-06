# AGENTS.md

## Agent skills

### pstack

When a pstack skill reads or writes model settings in Codex, Claude Code, or Antigravity, use `docs/agents/pstack-models.md` as its settings file for this project.

In Antigravity, use the native `self` subagent for pstack roles set to `inherit-parent`. When pstack calls `/swarm`, load `.agents/skills/swarm/SKILL.md` to run pstack’s swarm workflow.

### deliver

For `/deliver` or "deliver this" with a feature, bug, or issue, load `.agents/skills/deliver/SKILL.md` and follow it. It runs grill, implement, PR, CI, review, and end-to-end proof.

### Issue tracker

Issues are tracked in GitHub Issues (Eloyye/pb-tokei) via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
