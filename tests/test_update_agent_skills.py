"""Exercise the updater against a local mirror without contacting GitHub."""

import runpy
import subprocess
from pathlib import Path

import pytest

updater = runpy.run_path(
    str(Path(__file__).resolve().parents[1] / "scripts/update_agent_skills.py")
)
SETTINGS = updater["SETTINGS"]
git = updater["git"]
update = updater["update"]


@pytest.fixture
def repos(tmp_path: Path) -> tuple[Path, Path]:
    project = tmp_path / "project"
    mirror = tmp_path / "mirror"
    for repo in (project, mirror):
        repo.mkdir()
        git(repo, "init", "-q", "-b", "main")
    (mirror / "LICENSE").write_text("License\n")
    for base in (mirror, project / ".agents"):
        skill = base / "skills/demo/SKILL.md"
        skill.parent.mkdir(parents=True)
        skill.write_text("original\n")
    commit(mirror)
    pin = git(mirror, "rev-parse", "HEAD").decode().strip()
    settings = project / SETTINGS
    settings.parent.mkdir(parents=True)
    settings.write_text(f"# Source: backnotprop/pstack at {pin}\nfeature: inherit-parent\n")
    (mirror / "skills/demo/SKILL.md").write_text("updated\n")
    (mirror / "skills/new").mkdir()
    (mirror / "skills/new/SKILL.md").write_text("new\n")
    commit(mirror)
    return project, mirror


def commit(repo: Path) -> None:
    git(repo, "add", ".")
    git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "test")


def test_preview_update_and_repeat(repos: tuple[Path, Path]) -> None:
    project, mirror = repos
    demo = project / ".agents/skills/demo/SKILL.md"
    custom = project / ".agents/skills/deliver/SKILL.md"
    custom.parent.mkdir()
    custom.write_text("custom")
    update(project, str(mirror), check=True)
    assert demo.read_text() == "original\n"
    assert not (project / ".agents/skills/new").exists()

    update(project, str(mirror), check=False)
    assert demo.read_text() == "updated\n"
    assert (project / ".claude/skills/new").samefile(project / ".agents/skills/new")
    assert custom.read_text() == "custom"
    settings = (project / SETTINGS).read_bytes()
    assert git(mirror, "rev-parse", "HEAD").strip() in settings
    assert settings.endswith(b"feature: inherit-parent\n")

    (mirror / "SYNC-LOG.md").write_text("no upstream changes")
    commit(mirror)
    update(project, str(mirror), check=False)
    assert (project / SETTINGS).read_bytes() == settings


def test_conflict_keeps_entire_project_unchanged(repos: tuple[Path, Path]) -> None:
    project, mirror = repos
    demo = project / ".agents/skills/demo/SKILL.md"
    demo.write_text("local edit\n")
    settings = (project / SETTINGS).read_bytes()
    with pytest.raises(subprocess.CalledProcessError):
        update(project, str(mirror), check=False)
    assert demo.read_text() == "local edit\n"
    assert (project / SETTINGS).read_bytes() == settings
    assert not (project / ".agents/skills/new").exists()
