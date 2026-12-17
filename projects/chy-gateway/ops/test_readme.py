"""Keep the per-file README index current in CI and local source checkouts."""

import re
import shutil
import subprocess
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


class ReadmeTest(unittest.TestCase):
    def test_file_guide(self):
        readme = (ROOT / "README.md").read_text(encoding="utf-8")
        guide = readme.split("## 文件索引\n", 1)[1]
        entries = re.findall(r"^\| \[([^\]]+)\]\(([^)]+)\) \| ([^|]+) \|$", guide, re.M)
        listed = set()
        for label, path, description in entries:
            self.assertTrue((ROOT / path).is_file(), path)
            self.assertEqual(Path(path).name, label)
            self.assertTrue(description.strip(), path)
            self.assertNotIn(path, listed)
            listed.add(path)

        # CI checks all tracked files. An unpacked release can still check
        # source files and links without requiring a Git installation.
        expected = {p.relative_to(ROOT).as_posix() for d in ("cmd", "internal")
                    for p in (ROOT / d).rglob("*.go")}
        if shutil.which("git"):
            files = subprocess.run(["git", "ls-files", "-z", "--", "."], cwd=ROOT,
                                   capture_output=True, check=False)
            if files.returncode == 0:
                expected.update(filter(None, files.stdout.decode("utf-8").split("\0")))
        self.assertFalse(expected - listed, sorted(expected - listed))
