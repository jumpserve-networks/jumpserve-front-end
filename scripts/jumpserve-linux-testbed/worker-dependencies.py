#!/usr/bin/env python3
"""Stage public dependency files without running their code in the executor."""

import argparse
from configparser import Error as ConfigError, RawConfigParser
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from urllib.error import HTTPError
from urllib.parse import urlencode, urljoin, urlsplit
from urllib.request import ProxyHandler, build_opener

APT_STATUS = Path("/opt/jumpserve-linux-testbed/dpkg-status")
DEBIAN_KEYRING = "/usr/share/keyrings/debian-archive-keyring.gpg"
GIT_COMMIT = re.compile(r"[a-f0-9]{40}")
MAX_SOURCE_REPOSITORIES = 20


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


def open_dependency(url):
    opener = build_opener(ProxyHandler({}))
    return opener.open(mirror_endpoint() + "/fetch?" + urlencode({"url": url}), timeout=125)


def fetch(url, destination, expected):
    destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with TemporaryDirectory(dir=destination.parent, prefix=".dependency-") as scratch:
        candidate = Path(scratch) / "artifact"
        with open_dependency(url) as source, candidate.open("xb") as target:
            shutil.copyfileobj(source, target)
        digest = digest_file(candidate)
        if expected and expected != digest:
            raise ValueError("The dependency differs from its expected SHA-256.")
        os.link(candidate, destination)
    return {"source": url, "sha256": digest, "byte_count": destination.stat().st_size}


def github_repository(url):
    if url.startswith("git@github.com:"):
        url = "https://github.com/" + url.removeprefix("git@github.com:")
    parsed = urlsplit(url)
    match = re.fullmatch(r"/([\w-]+/[\w.-]+?)(?:\.git)?(?:/tree/([\w./-]+))?/?", parsed.path, flags=re.ASCII)
    if (parsed.scheme != "https" or parsed.netloc.lower() != "github.com" or parsed.query or parsed.fragment or
            not match or match[1].endswith(("/.", "/.."))):
        raise ValueError("Use a public GitHub repository or GitHub tree URL.")
    return match[1], match[2]


def github_metadata(url, limit):
    with open_dependency(url) as result:
        content = result.read(limit + 1)
    if len(content) > limit:
        raise ValueError("GitHub repository metadata exceeds the staging limit.")
    return content


def github_submodules(repository, revision, tree_url):
    config = RawConfigParser()
    try:
        content = github_metadata(f"https://raw.githubusercontent.com/{repository}/{revision}/.gitmodules", 1024 * 1024)
    except HTTPError as error:
        if error.code == 404:
            return
        raise
    config.read_string(content.decode("utf-8"))
    tree = json.loads(github_metadata(tree_url + "?recursive=1", 16 * 1024 * 1024))
    if tree.get("truncated") or not isinstance(tree.get("tree"), list):
        raise ValueError(f"GitHub did not return a complete submodule inventory for {repository}@{revision}.")
    gitlinks = {entry["path"]: entry.get("sha", "") for entry in tree["tree"] if entry.get("mode") == "160000"}
    submodules = {}
    for section in config.sections():
        if not section.startswith('submodule "'):
            continue
        path = config[section].get("path", "")
        target = PurePosixPath(path)
        if (not target.parts or target.is_absolute() or ".." in target.parts or "\\" in path or
                target.as_posix() != path or path in submodules or not GIT_COMMIT.fullmatch(gitlinks.get(path, ""))):
            raise ValueError(f"Invalid pinned submodule entry in {repository}@{revision}.")
        url = config[section].get("url", "")
        if url.startswith(("../", "./")):
            url = urljoin(f"https://github.com/{repository}/", url)
        child, ref = github_repository(url)
        if ref:
            raise ValueError("Submodule URLs must identify repositories. Revisions come from the parent Git tree.")
        submodules[path] = (target, child, gitlinks[path])
    if submodules.keys() != gitlinks.keys():
        raise ValueError(f"Some pinned submodules lack a source URL in {repository}@{revision}.")
    yield from submodules.values()


def stage_github(url, destination, revision=None, include_submodules=True):
    repository, ref = github_repository(url)
    if destination.exists():
        raise ValueError("Choose a new source directory. Retain the existing pinned source for reproducibility.")
    destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with TemporaryDirectory(dir=destination.parent, prefix=".source-dependencies-") as scratch:
        staged = Path(scratch) / "source"
        staged.mkdir(mode=0o700)
        records = []

        def stage(repo, requested, path):
            if len(records) >= MAX_SOURCE_REPOSITORIES:
                raise ValueError("The public source has too many repositories to stage in one call.")
            if not re.fullmatch(r"[\w.-]+(?:/[\w.-]+)*", requested, re.ASCII) or any(
                    part in (".", "..") for part in requested.split("/")):
                raise ValueError("Use a GitHub branch, tag, or full commit SHA.")
            api = f"https://api.github.com/repos/{repo}"
            try:
                commit = json.loads(github_metadata(f"{api}/commits/{requested}", 16 * 1024 * 1024))
                sha = commit.get("sha", "")
                tree = commit.get("commit", {}).get("tree", {}).get("sha", "")
                if (not GIT_COMMIT.fullmatch(sha) or not GIT_COMMIT.fullmatch(tree) or
                        (GIT_COMMIT.fullmatch(requested) and sha != requested)):
                    raise ValueError("GitHub did not return the requested commit and tree identities.")
                filename = f"source-{len(records)}.tar.gz"
                archive = f"https://codeload.github.com/{repo}/tar.gz/{sha}"
                record = fetch(archive, staged / filename, None)
                records.append({**record, "repository": f"https://github.com/{repo}", "revision": sha,
                                "path": path.as_posix(), "filename": filename})
                if include_submodules:
                    for child_path, child, pin in github_submodules(repo, sha, f"{api}/git/trees/{tree}"):
                        stage(child, pin, path / child_path)
            except HTTPError as error:
                raise ValueError(f"The mirror could not fetch {repo}@{requested} (HTTP {error.code}).") from error

        stage(repository, revision or ref or "HEAD", PurePosixPath("."))
        manifest = {"requested": url, "repositories": records}
        (staged / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
        staged.rename(destination)
    return manifest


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
    github = subcommands.add_parser("github", help="Stage commit-pinned public GitHub source archives.")
    github.add_argument("url")
    github.add_argument("output", help="New directory for source archives and the manifest.")
    github.add_argument("--revision", help="Branch, tag, or commit SHA to stage.")
    github.add_argument("--no-submodules", action="store_true")
    debian = subcommands.add_parser("apt")
    debian.add_argument("output", help="New packages directory to stage under the testbed inputs.")
    debian.add_argument("packages", nargs="+")
    args = parser.parse_args()
    try:
        output = workspace_path(args.output)
        if args.command == "apt":
            manifest = stage_debian(args.packages, output)
        elif args.command == "github":
            manifest = stage_github(args.url, output, args.revision, not args.no_submodules)
        else:
            if args.sha256 and not re.fullmatch(r"[a-f0-9]{64}", args.sha256):
                raise ValueError("An expected SHA-256 must be a lowercase hexadecimal digest.")
            manifest = fetch(args.url, output, args.sha256)
        print(json.dumps(manifest))
    except (OSError, ValueError, ConfigError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"Dependency staging failed: {error}\n")


if __name__ == "__main__":
    main()
