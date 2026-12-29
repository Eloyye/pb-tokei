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
    link = project / ".claude/skills/new"
    assert link.is_symlink()
    assert link.readlink() == Path("../../.agents/skills/new")
    assert (link / "SKILL.md").read_text() == "new\n"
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


def test_patch_paths_and_skill_removal(
    repos: tuple[Path, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    project, mirror = repos
    monkeypatch.setenv("GIT_CONFIG_COUNT", "1")
    monkeypatch.setenv("GIT_CONFIG_KEY_0", "diff.noprefix")
    monkeypatch.setenv("GIT_CONFIG_VALUE_0", "true")
    (mirror / "skills/README.md").write_text("about")
    commit(mirror)
    update(project, str(mirror), check=False)
    assert (project / ".agents/skills/README.md").read_text() == "about"
    assert not (project / ".claude/skills/README.md").is_symlink()
    custom = project / ".agents/skills/deliver/SKILL.md"
    custom.parent.mkdir()
    custom.write_text("custom")
    (mirror / "skills/new/SKILL.md").unlink()
    commit(mirror)
    update(project, str(mirror), check=False)
    assert not (project / ".agents/skills/new").exists()
    assert not (project / ".claude/skills/new").is_symlink()
    assert custom.read_text() == "custom"


@pytest.mark.parametrize("count", [0, 2])
def test_invalid_pin_count(repos: tuple[Path, Path], count: int) -> None:
    project, mirror = repos
    settings = project / SETTINGS
    settings.write_bytes(settings.read_bytes() * count)
    with pytest.raises(ValueError, match="Expected one"):
        update(project, str(mirror), check=False)


def test_missing_revision(repos: tuple[Path, Path]) -> None:
    project, mirror = repos
    pin = "# Source: backnotprop/pstack at " + "1" * 40
    (project / SETTINGS).write_text(pin)
    with pytest.raises(ValueError, match="Pinned revision"):
        update(project, str(mirror), check=False)
    assert (project / SETTINGS).read_text() == pin
    assert (project / ".agents/skills/demo/SKILL.md").read_text() == "original\n"


def test_license_only(repos: tuple[Path, Path]) -> None:
    project, mirror = repos
    license_file = project / ".agents/pstack-LICENSE"
    license_file.write_bytes((mirror / "LICENSE").read_bytes())
    update(project, str(mirror), check=False)
    (mirror / "LICENSE").write_text("changed\n")
    commit(mirror)
    update(project, str(mirror), check=False)
    assert license_file.read_text() == "changed\n"
    assert git(mirror, "rev-parse", "HEAD").strip() in (project / SETTINGS).read_bytes()


def test_reject_unsafe_entries(repos: tuple[Path, Path]) -> None:
    project, mirror = repos
    bad = mirror / "skills/bad.name"
    bad.mkdir()
    (bad / "SKILL.md").write_text("invalid")
    commit(mirror)
    with pytest.raises(ValueError, match="Unexpected upstream skill name"):
        update(project, str(mirror), check=False)
    (bad / "SKILL.md").unlink()
    (mirror / "skills/demo/link").symlink_to("../../outside")
    commit(mirror)
    with pytest.raises(ValueError, match="Unsupported upstream file mode"):
        update(project, str(mirror), check=False)
    assert not (project / ".agents/skills/demo/link").is_symlink()
