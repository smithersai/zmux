"""Check the SDK's public version independently of the daemon protocol."""

import sys
import unittest
from pathlib import Path

import zmux


class PackageVersionTests(unittest.TestCase):
    @unittest.skipUnless(sys.version_info >= (3, 11), "tomllib requires Python 3.11+")
    def test_version_matches_distribution(self) -> None:
        import tomllib

        manifest = Path(__file__).resolve().parents[1] / "pyproject.toml"
        with manifest.open("rb") as source:
            project = tomllib.load(source)["project"]
        self.assertEqual(zmux.__version__, project["version"])
