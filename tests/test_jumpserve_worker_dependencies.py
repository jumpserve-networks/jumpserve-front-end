"""Verify public source staging without contacting upstream services."""

import hashlib
import importlib.util
import io
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.error import HTTPError


SCRIPT = Path(__file__).resolve().parents[1] / "scripts/jumpserve-linux-testbed/worker-dependencies.py"
SPEC = importlib.util.spec_from_file_location("worker_dependencies", SCRIPT)
dependencies = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(dependencies)

ROOT = "example/parent"
CHILD = "example/child"
ROOT_PIN = "a" * 40
CHILD_PIN = "b" * 40
TREE = "c" * 40
SUBMODULE = "vendor/child"


class GithubStagingTests(unittest.TestCase):
    def setUp(self):
        scratch = TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.output = Path(scratch.name) / "source"
        self.gitmodules = b'[submodule "child"]\n\tpath = vendor/child\n\turl = ../child.git\n\tbranch = main\n'
        self.tree = {"truncated": False, "tree": [{"path": SUBMODULE, "mode": "160000", "sha": CHILD_PIN}]}
        self.calls = []
        patcher = patch.object(dependencies, "open_dependency", self.open_fixture)
        patcher.start()
        self.addCleanup(patcher.stop)

    def open_fixture(self, url):
        self.calls.append(url)
        api = "https://api.github.com/repos/"
        raw = "https://raw.githubusercontent.com/"
        archive = "https://codeload.github.com/"
        fixtures = {
            api + ROOT + "/commits/release/v1": json.dumps({"sha": ROOT_PIN, "commit": {"tree": {"sha": TREE}}}).encode(),
            api + CHILD + "/commits/" + CHILD_PIN: json.dumps({"sha": CHILD_PIN, "commit": {"tree": {"sha": TREE}}}).encode(),
            api + ROOT + "/git/trees/" + TREE + "?recursive=1": json.dumps(self.tree).encode(),
            raw + ROOT + "/" + ROOT_PIN + "/.gitmodules": self.gitmodules,
            archive + ROOT + "/tar.gz/" + ROOT_PIN: b"parent bytes",
            archive + CHILD + "/tar.gz/" + CHILD_PIN: b"child bytes",
        }
        if url not in fixtures:
            raise HTTPError(url, 404, "Missing", {}, None)
        return io.BytesIO(fixtures[url])

    def test_stages_branch_and_recursive_submodule_archive_at_recorded_commit(self):
        staged = dependencies.stage_github("https://github.com/example/parent/tree/release/v1", self.output)
        self.assertEqual(staged, json.loads((self.output / "manifest.json").read_text()))
        root, child = staged["repositories"]
        self.assertEqual((root["path"], root["revision"]), (".", ROOT_PIN))
        self.assertEqual((child["path"], child["revision"]), (SUBMODULE, CHILD_PIN))
        self.assertEqual(child["sha256"], hashlib.sha256(b"child bytes").hexdigest())
        self.assertEqual((self.output / child["filename"]).read_bytes(), b"child bytes")
        self.assertFalse(any(url.endswith("/commits/main") for url in self.calls))

    def test_rejects_unknown_submodule_host_without_publishing_partial_inputs(self):
        self.gitmodules = self.gitmodules.replace(b"../child.git", b"https://private.example/child.git")
        with self.assertRaisesRegex(ValueError, "public GitHub"):
            dependencies.stage_github("https://github.com/example/parent", self.output, "release/v1")
        self.assertFalse(self.output.exists())
        self.assertFalse(any("private.example" in url for url in self.calls))

    def test_rejects_truncated_submodule_inventory(self):
        self.tree["truncated"] = True
        with self.assertRaisesRegex(ValueError, "complete submodule inventory"):
            dependencies.stage_github("https://github.com/example/parent", self.output, "release/v1")
        self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()
