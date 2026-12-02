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
unknown. What a build records says which of the three it was (`from`).

    python3 pipeline/mokuji.py   # prints the path to the pinned CLI
"""

import hashlib
import io
import json
import os
import pathlib
import platform as pf
import subprocess
import sys
import tarfile
import time
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent


def pinned():
    return json.loads((ROOT / "pipeline" / "tools.json").read_text())["mokuji"]


def ensure(work):
    """(path to the binary, what to record about it)."""
    pin = pinned()
    if os.environ.get("MOKUJI"):
        # Someone else's binary: what it was built from is not known.
        return os.environ["MOKUJI"], {"repo": pin["repo"], "version": None, "commit": None, "from": "MOKUJI", "binary": os.environ["MOKUJI"]}
    info = {"repo": pin["repo"], "version": pin["version"], "commit": pin["commit"]}
    platform = PLATFORMS.get((pf.system(), pf.machine()))
    if platform in pin["release"]:
        return downloaded(pathlib.Path(work).resolve() / "tools", pin, platform), {**info, "from": "release"}
    info["from"] = "source"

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
        subprocess.run(["cargo", "build", "--release", "--locked", "--quiet", "--features", "cli", "--bin", "mokuji"], cwd=src, check=True)
    return str(binary), info


# (platform.system(), platform.machine()) to the release's name for it; a
# platform not here (Windows, say) builds from source.
PLATFORMS = {
    ("Darwin", "arm64"): "darwin_arm64",
    ("Darwin", "x86_64"): "darwin_amd64",
    ("Linux", "x86_64"): "linux_amd64",
    ("Linux", "aarch64"): "linux_arm64",
}


def downloaded(tools, pin, platform):
    """The release's binary for `platform`, downloaded once and checked.

    The binary is kept with the tarball's hash beside it, and used again only
    while tools.json pins that hash."""
    version = pin["version"]
    want = pin["release"][platform]
    binary = tools / f"mokuji-{version}-{platform}" / "mokuji"
    stamp = binary.with_name("tarball.sha256")
    if binary.exists() and stamp.exists() and stamp.read_text().strip() == want:
        return str(binary)
    name = f"mokuji_{version}_{platform}.tar.gz"
    url = f"{pin['repo']}/releases/download/v{version}/{name}"
    data = None
    for attempt in range(4):
        print(f"downloading {url}", file=sys.stderr)
        try:
            with urllib.request.urlopen(url, timeout=60) as r:
                data = r.read()
            break
        except OSError as e:  # URLError, a timeout, a dropped connection
            if attempt == 3:
                raise SystemExit(f"{name}: {e}")
            time.sleep(5 * 2 ** attempt)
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
    stamp.write_text(want + "\n")
    return str(binary)


if __name__ == "__main__":
    print(ensure(ROOT / "work")[0])
