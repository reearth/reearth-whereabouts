"""The mokuji CLI at the commit pipeline/tools.json pins.

The pinned commit is exported from a local clone (MOKUJI_REPO, by default
../mokuji next to this repository) with `git archive`, so the clone's working
tree and branch do not matter, or cloned from GitHub when there is none, and
built with cargo under work/tools/. MOKUJI=/path/to/mokuji skips all that and
uses that binary; the build then records its commit as unknown.
"""

import json
import os
import pathlib
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent


def pinned():
    return json.loads((ROOT / "pipeline" / "tools.json").read_text())["mokuji"]


def ensure(work):
    """(path to the binary, what to record about it)."""
    pin = pinned()
    if os.environ.get("MOKUJI"):
        return os.environ["MOKUJI"], {"repo": pin["repo"], "commit": None, "binary": os.environ["MOKUJI"]}

    commit = pin["commit"]
    src = pathlib.Path(work).resolve() / "tools" / f"mokuji-{commit[:12]}"
    binary = src / "target" / "release" / "mokuji"
    if not binary.exists():
        src.mkdir(parents=True, exist_ok=True)
        local = pathlib.Path(os.environ.get("MOKUJI_REPO", ROOT.parent / "mokuji"))
        if (local / ".git").exists():
            archive = subprocess.run(["git", "-C", str(local), "archive", commit], check=True, capture_output=True)
            subprocess.run(["tar", "-x", "-C", str(src)], input=archive.stdout, check=True)
        else:
            subprocess.run(["git", "clone", "--quiet", pin["repo"], str(src)], check=True)
            subprocess.run(["git", "-C", str(src), "checkout", "--quiet", commit], check=True)
        print(f"building mokuji {commit[:12]}", file=sys.stderr)
        subprocess.run(["cargo", "build", "--release", "--quiet", "-p", "mokuji-cli"], cwd=src, check=True)
    return str(binary), {"repo": pin["repo"], "commit": commit}
