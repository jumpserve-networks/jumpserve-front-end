#!/usr/bin/env python3
"""Stage public dependency files without running their code in the executor."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from urllib.parse import urlencode, urlsplit
from urllib.request import ProxyHandler, build_opener

APT_STATUS = Path("/opt/jumpserve-linux-testbed/dpkg-status")
DEBIAN_KEYRING = "/usr/share/keyrings/debian-archive-keyring.gpg"


def workspace_path(value):
    root = Path.cwd().resolve()
    path = Path(value).absolute()
    if path.resolve() != path or not path.is_relative_to(root) or path == root:
        raise ValueError("Stage dependencies at a new path inside the experiment workspace.")
    return path


def mirror_endpoint():
    value = os.environ.get("JUMPSERVE_DEPENDENCY_MIRROR", "")
    endpoint = urlsplit(value)
    if not re.fullmatch(r"http://(?:\d{1,3}\.){3}\d{1,3}:8747", value) or endpoint.port != 8747:
        raise ValueError("The hosted dependency mirror is unavailable in this executor.")
    return value


def digest_file(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def fetch(url, destination, expected):
    mirror = mirror_endpoint()
    destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with TemporaryDirectory(dir=destination.parent, prefix=".dependency-") as scratch:
        candidate = Path(scratch) / "artifact"
        opener = build_opener(ProxyHandler({}))
        with opener.open(mirror + "/fetch?" + urlencode({"url": url}), timeout=125) as source, candidate.open("xb") as target:
            shutil.copyfileobj(source, target)
        digest = digest_file(candidate)
        if expected and expected != digest:
            raise ValueError("The dependency differs from its expected SHA-256.")
        os.link(candidate, destination)
    return {"source": url, "sha256": digest, "byte_count": destination.stat().st_size}


def stage_debian(packages, destination):
    if not all(re.fullmatch(r"[a-z0-9][a-z0-9+.-]*(?:=[a-zA-Z0-9.+:~_-]+)?", item) for item in packages):
        raise ValueError("Use Debian package names or package=version pins.")
    mirror = mirror_endpoint()
    if destination.exists():
        raise ValueError("Choose a new package directory. Retain the existing resolved packages for reproducibility.")
    destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with TemporaryDirectory(dir=destination.parent, prefix=".debian-dependencies-") as scratch:
        work = Path(scratch)
        sources = work / "sources.list"
        sources.write_text(
            "".join(f"deb [arch=amd64 signed-by={DEBIAN_KEYRING}] {mirror}/{path} {suite} main\n"
                    for path, suite in (("debian", "bookworm"), ("debian", "bookworm-updates"),
                                        ("debian-security", "bookworm-security"))),
            encoding="utf-8",
        )
        for name in ("lists", "archives", "packages", "configuration-parts"):
            (work / name).mkdir(mode=0o700)
        parts = work / "configuration-parts"
        configuration = work / "apt.conf"
        configuration.write_text(f'Dir::Etc::Main "/dev/null";\nDir::Etc::Parts {json.dumps(str(parts))};\n',
                                 encoding="utf-8")
        environment = {**os.environ, "APT_CONFIG": str(configuration)}
        apt = ["apt-get", "-o", f"Dir::Etc::sourcelist={sources}", "-o", f"Dir::Etc::sourceparts={parts}",
               "-o", f"Dir::State::status={APT_STATUS}", "-o", f"Dir::State::lists={work / 'lists'}",
               "-o", f"Dir::Cache::archives={work / 'archives'}", "-o", "Dir::Cache::pkgcache=",
               "-o", "Dir::Cache::srcpkgcache=", "-o", "Debug::NoLocking=1", "-o", "Acquire::Languages=none",
               "-o", "Acquire::http::Proxy=DIRECT", "-o", "Acquire::Retries=1", "-o", "APT::Update::Error-Mode=any"]
        subprocess.run([*apt, "update"], check=True, stdout=sys.stderr, env=environment)
        subprocess.run([*apt, "--download-only", "--no-install-recommends", "--no-remove", "--assume-yes", "install", *packages],
                       check=True, stdout=sys.stderr, env=environment)
        staged = work / "packages"
        records = []
        for archive in sorted((work / "archives").glob("*.deb")):
            identity = subprocess.check_output(["dpkg-deb", "-f", str(archive), "Package", "Version", "Architecture"], text=True)
            record = dict(line.split(": ", 1) for line in identity.strip().splitlines())
            records.append({"package": record["Package"], "version": record["Version"], "architecture": record["Architecture"],
                            "filename": archive.name, "sha256": digest_file(archive)})
            archive.rename(staged / archive.name)
        manifest = {"source": "Debian Bookworm signed archives", "requested": packages, "packages": records}
        (staged / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        staged.rename(destination)
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subcommands = parser.add_subparsers(dest="command", required=True)
    public = subcommands.add_parser("fetch")
    public.add_argument("url")
    public.add_argument("output")
    public.add_argument("--sha256")
    debian = subcommands.add_parser("apt")
    debian.add_argument("output", help="New packages directory to stage under the testbed inputs.")
    debian.add_argument("packages", nargs="+")
    args = parser.parse_args()
    try:
        output = workspace_path(args.output)
        if args.command == "apt":
            manifest = stage_debian(args.packages, output)
        else:
            if args.sha256 and not re.fullmatch(r"[a-f0-9]{64}", args.sha256):
                raise ValueError("An expected SHA-256 must be a lowercase hexadecimal digest.")
            manifest = fetch(args.url, output, args.sha256)
        print(json.dumps(manifest))
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"Dependency staging failed: {error}\n")


if __name__ == "__main__":
    main()
