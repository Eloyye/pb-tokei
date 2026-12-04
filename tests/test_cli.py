import subprocess
import sys


def test_python_module_entrypoint_help() -> None:
    result = subprocess.run(
        [sys.executable, "-I", "-B", "-m", "pb_tokei", "--help"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0
    assert "usage:" in result.stdout.lower()
    assert "annotate" in result.stdout
