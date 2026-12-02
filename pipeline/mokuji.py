"""The mokuji CLI at the release pipeline/tools.json pins.

The release's binary for this platform is downloaded from GitHub
(`<repo>/releases/download/v<version>/mokuji_<version>_<os>_<arch>.tar.gz`)
into work/tools/ and checked against its hash in tools.json, the tarball's,
as the release's checksums file gives it. On a platform the release has no
binary for, the release's commit is built with cargo instead: exported from
a local clone (MOKUJI_REPO, by default ../mokuji next to this repository)
with `git archive`, so the clone's working tree and branch do not matter, or
cloned from GitHub when there is none. MOKUJI=/path/to/mokuji skips all
that and uses that binary; the build then records what it was built from as
unknown.
"""

import hashlib
import io
import json
import os
import pathlib
import subprocess
import sys
import tarfile
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent


def pinned():
    return json.loads((ROOT / "pipeline" / "tools.json").read_text())["mokuji"]


def ensure(work):
    """(path to the binary, what to record about it)."""
    pin = pinned()
    if os.environ.get("MOKUJI"):
        # Someone else's binary: what it was built from is not known.
        return os.environ["MOKUJI"], {"repo": pin["repo"], "commit": None, "binary": os.environ["MOKUJI"]}
    info = {"repo": pin["repo"], "version": pin["version"], "commit": pin["commit"]}
    platform = PLATFORMS.get((os.uname().sysname, os.uname().machine))
    if platform in pin["release"]:
        return downloaded(pathlib.Path(work).resolve() / "tools", pin, platform), info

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
        subprocess.run(["cargo", "build", "--release", "--quiet", "--features", "cli", "--bin", "mokuji"], cwd=src, check=True)
    return str(binary), info


# (uname's system, machine) to the release's name for the platform.
PLATFORMS = {
    ("Darwin", "arm64"): "darwin_arm64",
    ("Darwin", "x86_64"): "darwin_amd64",
    ("Linux", "x86_64"): "linux_amd64",
    ("Linux", "aarch64"): "linux_arm64",
}


def downloaded(tools, pin, platform):
    """The release's binary for `platform`, downloaded once and checked."""
    version = pin["version"]
    binary = tools / f"mokuji-{version}-{platform}" / "mokuji"
    if binary.exists():
        return str(binary)
    name = f"mokuji_{version}_{platform}.tar.gz"
    url = f"{pin['repo']}/releases/download/v{version}/{name}"
    print(f"downloading {url}", file=sys.stderr)
    with urllib.request.urlopen(url) as r:
        data = r.read()
    digest = hashlib.sha256(data).hexdigest()
    if digest != pin["release"][platform]:
        raise SystemExit(f"{name}: sha256 {digest}, not tools.json's {pin['release'][platform]}")
    binary.parent.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(data)) as tar:
        member = tar.getmember("mokuji")
        if not member.isfile():
            raise SystemExit(f"{name}: mokuji is not a file")
        tmp = binary.with_suffix(".part")
        tmp.write_bytes(tar.extractfile(member).read())
    tmp.chmod(0o755)
    tmp.replace(binary)
    return str(binary)
