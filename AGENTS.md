# AGENTS.md

## Agent skills

### pstack

When a pstack skill reads or writes model settings in Codex, Claude Code, or Antigravity, use `docs/agents/pstack-models.md` as its settings file for this project.

In Antigravity, use the native `self` subagent for pstack roles set to `inherit-parent`. When pstack calls `/swarm`, load `.agents/skills/swarm/SKILL.md` to run pstack’s swarm workflow.

### deliver

For `/deliver` or "deliver this" with a feature, bug, or issue, load `.agents/skills/deliver/SKILL.md` and follow it. It runs implement, PR, CI, review, and end-to-end proof.

Asking for `/deliver` or "deliver this" counts as an explicit request to use subagents: spawn them wherever the deliver or poteto-mode steps call for them (for example, Feature playbook step 4 delegates the implementation), without asking again.

### Issue tracker

Issues are tracked in GitHub Issues (Eloyye/pb-tokei) via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

## Compute

Never run model inference or training on local MPS (Apple GPU). It freezes the Mac. Run Vision Tasks and other model work on Modal cloud compute instead. If a script defaults to `mps`, pass the Modal entrypoint or a cloud flag; do not fall back to local `mps` or `cpu` for heavy work. If Modal is unavailable, stop and ask.
