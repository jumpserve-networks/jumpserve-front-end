"""Transfer verified assessment checkpoints through the coordinator, without worker AWS credentials."""

import argparse
import base64
from contextlib import ExitStack, contextmanager
from datetime import datetime, timezone
from gzip import GzipFile
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile

PART_SIZE = 64 * 1024 * 1024
MAX_METADATA = 32 * 1024 * 1024
MAX_DELTA = 26 * 1024 ** 3
MAX_FILES = 150_000
HEX = re.compile(r"[a-f0-9]{64}")
TOKEN = re.compile(r"[a-f0-9]{32}")
UUID = re.compile(r"[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}")
INDEX = "checkpoint.json"
REQUESTS = ".checkpoint-requests"
HOST_FILES = {"hosted-finalization.json", "hosted-capabilities.json", "hosted-claim-recovery.json",
              "hosted-worker.log", "hosted-build.log", "hosted-dependency-staging.log",
              "hosted-extension-complete.json", "hosted-checkpoint/wizard-step-2.json",
              "hosted-checkpoint/wizard-step-3.json"}
FROZEN_FILES = {"hosted-checkpoint/primary-claims.json", "hosted-checkpoint/campaign-protocol.sha256",
                "hosted-checkpoint/experiment-protocol.json", "hosted-checkpoint/continuation.json"}
EXTENSION_PLAN = re.compile(r"hosted-checkpoint/continuation-[1-9][0-9]{0,3}\.json")
BREAKDOWN_RESULT = "hosted-checkpoint/wizard-step-2.json"
BREAKDOWN_FILES = {BREAKDOWN_RESULT, "hosted-checkpoint/primary-claims.json", "generator/primary-claims.json"}


class CheckpointError(RuntimeError):
    """A bounded diagnostic suitable for the coordinator journal."""


class CheckpointConflict(CheckpointError):
    """A failed write fence requires the coordinator to stop its attempt."""


def valid_path(name):
    path = PurePosixPath(name)
    return (0 < len(name) <= 1024 and name == path.as_posix() and not path.is_absolute()
            and ".." not in path.parts and len(path.parts) <= 32
            and not any(ord(char) < 32 or ord(char) == 127 for char in name)
            and REQUESTS not in path.parts
            and not path.name.startswith(".campaign-progress-tmp-")
            and not (path.name.startswith(".campaign-activity-") and path.suffix == ".jsonl")
            and (name in HOST_FILES | FROZEN_FILES or EXTENSION_PLAN.fullmatch(name)
                 or (len(path.parts) > 1 and is_evidence_tree(path.parts[0]))))


def is_evidence_tree(name):
    return name == "generator" or bool(re.fullmatch(r"\.claim-continuation-[a-zA-Z0-9]{6}", name))


def evidence_trees(root):
    return sorted(path for path in root.iterdir()
                  if is_evidence_tree(path.name) and path.is_dir() and not path.is_symlink())


@contextmanager
def open_regular(root, name):
    """Reject links in every component, even when files change during a scan."""
    with ExitStack() as opened:
        directory = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        opened.callback(os.close, directory)
        *parents, leaf = PurePosixPath(name).parts
        for component in parents:
            directory = os.open(component, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
            opened.callback(os.close, directory)
        fd = os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(fd, "rb") as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise CheckpointError("The checkpoint source is not a regular file.")
            yield stream


def scan(root):
    for key in sorted(HOST_FILES | FROZEN_FILES):
        source = root / key
        if source.is_file() and not source.is_symlink():
            yield key
    for source in sorted((root / "hosted-checkpoint").glob("continuation-*.json")):
        name = source.relative_to(root).as_posix()
        if EXTENSION_PLAN.fullmatch(name) and source.is_file() and not source.is_symlink():
            yield name
    for tree in evidence_trees(root):
        for path, dirs, files in os.walk(tree, followlinks=False):
            # Trial input copies are scratch space. The original frozen inputs live in the workspace.
            dirs[:] = sorted(name for name in dirs if name != REQUESTS and not name.startswith(".campaign-input-"))
            for name in sorted(files):
                entry = Path(path) / name
                relative = entry.relative_to(root).as_posix()
                with suppress_missing():
                    if valid_path(relative) and stat.S_ISREG(entry.lstat().st_mode):
                        yield relative


def fingerprint(info):
    return [info.st_size, info.st_mtime_ns, info.st_mode & 0o700, info.st_ctime_ns, info.st_ino]


def emit_delta(root, baseline, output):
    generator = root / "generator"
    initial = generator.lstat()
    if not stat.S_ISDIR(initial.st_mode):
        raise CheckpointError("The Generator workspace is unavailable.")
    requests = set()
    for tree in evidence_trees(root):
        request_dir = tree / REQUESTS
        with suppress_missing():
            if request_dir.is_dir() and not request_dir.is_symlink():
                requests.update(path.name for path in request_dir.iterdir() if TOKEN.fullmatch(path.name))
    files = {}
    size = 0
    with GzipFile(fileobj=output, mode="wb", compresslevel=1, mtime=0) as compressed, \
            tarfile.open(fileobj=compressed, mode="w|") as archive:
        for name in scan(root):
            with suppress_missing():
                with open_regular(root, name) as stream:
                    current = fingerprint(os.fstat(stream.fileno()))
                    if len(files) >= MAX_FILES:
                        raise CheckpointError("The checkpoint has too many workspace files.")
                    if baseline.get(name) != current:
                        size += current[0]
                        if size > MAX_DELTA:
                            raise CheckpointError("The checkpoint exceeds the workspace size limit.")
                        member = tarfile.TarInfo(name)
                        member.size, member.mode = current[0], current[2]
                        archive.addfile(member, stream)
                        if fingerprint(os.fstat(stream.fileno())) != current:
                            raise CheckpointError("A workspace file changed during checkpoint transfer.")
                    files[name] = current
        if generator.lstat().st_ino != initial.st_ino:
            raise CheckpointError("The Generator workspace changed during checkpoint transfer.")
        metadata = json.dumps({"files": files, "requests": sorted(requests)}).encode()
        if len(metadata) > MAX_METADATA:
            raise CheckpointError("The checkpoint metadata exceeds its size limit.")
        member = tarfile.TarInfo(INDEX)
        member.size = len(metadata)
        archive.addfile(member, BytesIO(metadata))


@contextmanager
def suppress_missing():
    try:
        yield
    except FileNotFoundError:
        pass


def read_json_bytes(stream):
    body = stream.read(MAX_METADATA + 1)
    if len(body) > MAX_METADATA:
        raise CheckpointError("The checkpoint metadata exceeds its size limit.")
    return json.loads(body)


def apply_delta(source, target, baseline, *, decoded=False):
    changed = set()
    size = 0
    metadata = None
    opened = tarfile.open(fileobj=source, mode="r|") if decoded else tarfile.open(source, "r|gz")
    with opened as archive:
        for member in archive:
            name = member.name
            if not member.isfile() or metadata is not None:
                raise CheckpointError("The checkpoint contains an invalid archive entry.")
            if name == INDEX:
                with archive.extractfile(member) as stream:
                    metadata = read_json_bytes(stream)
                continue
            size += member.size
            if not valid_path(name) or name in changed or len(changed) >= MAX_FILES or size > MAX_DELTA:
                raise CheckpointError("The checkpoint contains an invalid file or exceeds its size limit.")
            changed.add(name)
            if target is None:
                continue
            file = target / name
            if shutil.disk_usage(target).free < member.size + 128 * 1024 ** 2:
                raise CheckpointError("The coordinator disk has insufficient space to verify the retained evidence.")
            file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with archive.extractfile(member) as stream, tempfile.NamedTemporaryFile(dir=file.parent, delete=False) as draft:
                pending = Path(draft.name)
                try:
                    shutil.copyfileobj(stream, draft)
                    draft.flush()
                    if draft.tell() != member.size:
                        raise CheckpointError("The checkpoint contains an incomplete file.")
                    os.fchmod(draft.fileno(), (member.mode & 0o100) | 0o600)
                    pending.replace(file)
                finally:
                    pending.unlink(missing_ok=True)
    if not isinstance(metadata, dict) or set(metadata) != {"files", "requests"} or not isinstance(metadata["files"], dict):
        raise CheckpointError("The checkpoint contains no valid file index.")
    files = metadata["files"]
    if len(files) > MAX_FILES or any(not valid_path(name) or not isinstance(attrs, list) or len(attrs) != 5
                                    or any(type(value) is not int for value in attrs)
                                    or attrs[0] < 0 or attrs[2] < 0 or attrs[4] < 0
                                    for name, attrs in files.items()):
        raise CheckpointError("The checkpoint file index is invalid.")
    if changed != {name for name, attrs in files.items() if baseline.get(name) != attrs}:
        raise CheckpointError("The checkpoint file index does not match the archive.")
    for name in changed if target is not None else ():
        restored = target / name
        if restored.stat().st_size != files[name][0]:
            raise CheckpointError("A restored checkpoint file has an incorrect size.")
        os.utime(restored, ns=(files[name][1], files[name][1]))
    for name in baseline.keys() - files.keys() if target is not None else ():
        (target / name).unlink(missing_ok=True)
    requests = metadata["requests"]
    if not isinstance(requests, list) or len(requests) > MAX_FILES or any(
        not isinstance(key, str) or not TOKEN.fullmatch(key) for key in requests
    ):
        raise CheckpointError("The checkpoint acknowledgement list is invalid.")
    return files, requests


class S3:
    def __init__(self, bucket, assessment, region):
        if not re.fullmatch(r"[a-z0-9-]{3,63}", bucket) or not UUID.fullmatch(assessment):
            raise CheckpointError("The assessment checkpoint location is invalid.")
        self.prefix = f"assessment-checkpoints/{assessment}/"
        self.bucket = bucket
        self.region = region

    def call(self, operation, name, *args, missing=False):
        env = dict(os.environ, AWS_IGNORE_CONFIGURED_ENDPOINT_URLS="true", AWS_MAX_ATTEMPTS="2")
        # Checkpoints are accessed by the coordinator instance role, separate from the worker lease role.
        for key in ("AWS_PROFILE", "AWS_DEFAULT_PROFILE", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY",
                    "AWS_SESSION_TOKEN", "AWS_ENDPOINT_URL", "AWS_ENDPOINT_URL_S3"):
            env.pop(key, None)
        key_option = ["--prefix", self.prefix + name] if operation == "list-objects-v2" else ["--key", self.prefix + name]
        command = ["aws", "--region", self.region, "--no-cli-pager", "--output", "json",
                   "--cli-connect-timeout", "5", "--cli-read-timeout", "30", "s3api", operation,
                   "--bucket", self.bucket, *key_option, *args]
        try:
            result = subprocess.run(command, capture_output=True, timeout=75, env=env)
        except subprocess.TimeoutExpired:
            raise CheckpointError(f"Checkpoint storage {operation} timed out.") from None
        if result.returncode:
            error = re.search(rb"An error occurred \(([a-zA-Z0-9]+)\)", result.stderr)
            code = error[1].decode() if error else "unknown"
            if missing and code in {"NoSuchKey", "NotFound", "404"}:
                return None
            if operation == "put-object" and code in {"PreconditionFailed", "412"}:
                return False
            raise CheckpointError(f"Checkpoint storage {operation} failed ({code}).")
        return json.loads(result.stdout)

    def download(self, name, target, *, missing=False):
        if missing:
            result = self.call("list-objects-v2", name, "--max-keys", "1")
            if not any(obj["Key"] == self.prefix + name for obj in result.get("Contents", [])):
                return None
        return self.call("get-object", name, str(target), missing=missing)

    def write(self, name, path, checksum, *, etag=None):
        precondition = ["--if-match", etag] if etag else ["--if-none-match", "*"]
        return self.call("put-object", name, "--body", str(path), "--checksum-sha256",
                         base64.b64encode(bytes.fromhex(checksum)).decode(), *precondition)


def digest(data):
    return hashlib.sha256(data).hexdigest()


class Checkpoints:
    def __init__(self, store):
        self.store = store
        self.etag = None
        self.index = {"deltas": [], "files": {}, "final": False}

    def load(self, scratch):
        path = scratch / "manifest"
        result = self.store.download("manifest.json", path, missing=True)
        if result:
            with path.open("rb") as stream:
                self.index = read_json_bytes(stream)
            self.etag = result["ETag"]
            if (set(self.index) != {"deltas", "files", "final", "saved_at"} or type(self.index["final"]) is not bool
                    or not isinstance(self.index["deltas"], list) or len(self.index["deltas"]) > 20_000
                    or not isinstance(self.index["files"], dict) or len(self.index["files"]) > MAX_FILES):
                raise CheckpointError("The stored checkpoint manifest is invalid.")

    def commit(self, parts, files, scratch, *, final=False):
        if not parts and self.index["final"] == final:
            return self.index.get("saved_at")
        deltas = [*self.index["deltas"], parts] if parts else self.index["deltas"]
        at = datetime.now(timezone.utc).isoformat()
        candidate = {"deltas": deltas, "files": files, "final": final, "saved_at": at}
        data = json.dumps(candidate, separators=(",", ":")).encode()
        if len(data) > MAX_METADATA:
            raise CheckpointError("The checkpoint index exceeds its storage limit.")
        manifest = scratch / "new-manifest"
        manifest.write_bytes(data)
        try:
            response = self.store.write("manifest.json", manifest, digest(data), etag=self.etag)
        except CheckpointError:
            original = self.etag
            self.load(scratch)
            if self.etag == original:
                raise
            response = False
        if not response:
            # Reconcile a timed-out upload without allowing a stale coordinator to overwrite newer state.
            self.load(scratch)
            if self.index["deltas"] != deltas or self.index["final"] != final or self.index["files"] != files:
                raise CheckpointConflict("A different coordinator committed a checkpoint.")
            return self.index["saved_at"]
        self.index, self.etag = candidate, response["ETag"]
        return at

    def restore(self, target, scratch):
        target.mkdir(mode=0o700)
        files = {}
        for delta in self.index["deltas"]:
            if not isinstance(delta, list) or not 1 <= len(delta) <= (MAX_DELTA // PART_SIZE + 4):
                raise CheckpointError("The stored checkpoint has an invalid part list.")
            with GzipFile(fileobj=CheckpointReader(self.store, scratch, delta), mode="rb") as decoded:
                files, _ = apply_delta(decoded, target, files, decoded=True)
                while decoded.read(64 * 1024):
                    pass
        if files != self.index["files"]:
            raise CheckpointError("The restored files differ from the committed checkpoint index.")
        return files


class CheckpointParts:
    """Stream a delta into bounded objects while the coordinator verifies the archive."""

    def __init__(self, source, storage, scratch):
        self.source = source
        self.storage = storage
        self.scratch = scratch
        self.pending = bytearray()
        self.parts = []
        self.size = 0

    def read(self, size):
        block = self.source.read(size)
        self.size += len(block)
        if self.size > MAX_DELTA + MAX_METADATA:
            raise CheckpointError("The compressed checkpoint exceeds its transfer budget.")
        self.pending.extend(block)
        while len(self.pending) >= PART_SIZE:
            self.write(bytes(self.pending[:PART_SIZE]))
            del self.pending[:PART_SIZE]
        return block

    def write(self, data):
        checksum = digest(data)
        path = self.scratch / "part"
        path.write_bytes(data)
        if not self.storage.write(f"parts/{checksum}", path, checksum):
            self.storage.download(f"parts/{checksum}", path)
            if path.stat().st_size != len(data) or digest(path.read_bytes()) != checksum:
                raise CheckpointError("An existing checkpoint part did not match its checksum.")
        self.parts.append(checksum)

    def finish(self):
        if self.pending:
            self.write(bytes(self.pending))
            self.pending.clear()
        return self.parts


class CheckpointReader:
    def __init__(self, storage, scratch, parts):
        self.storage = storage
        self.path = scratch / "download-part"
        self.parts = iter(parts)
        self.pending = BytesIO()

    def read(self, size):
        data = self.pending.read(size)
        while len(data) < size:
            checksum = next(self.parts, None)
            if checksum is None:
                break
            if not isinstance(checksum, str) or not HEX.fullmatch(checksum):
                raise CheckpointError("The stored checkpoint has an invalid part checksum.")
            self.storage.download(f"parts/{checksum}", self.path)
            with self.path.open("rb") as stream:
                part = stream.read(PART_SIZE + 1)
            if len(part) > PART_SIZE or digest(part) != checksum:
                raise CheckpointError("A stored checkpoint part did not match its checksum.")
            self.pending = BytesIO(part)
            data += self.pending.read(size - len(data))
        return data


def verify_transfer(stream, baseline):
    with GzipFile(fileobj=stream, mode="rb") as decoded:
        files, requests = apply_delta(decoded, None, baseline, decoded=True)
        while decoded.read(64 * 1024):
            pass
    return files, requests


def coordinator_breakdown_index(index):
    files = index["files"]
    return (not index["final"] and len(index["deltas"]) <= 32 and
            (not files or BREAKDOWN_RESULT in files) and
            all(name in BREAKDOWN_FILES and isinstance(attributes, list) and len(attributes) == 5 and
                type(attributes[0]) is int and 0 < attributes[0] <= 400_000
                for name, attributes in files.items()))


def read_coordinator_breakdown(store, destination, scratch):
    store.load(scratch)
    if not coordinator_breakdown_index(store.index):
        return {"status": "worker"}
    if not store.index["deltas"]:
        return {"status": "empty", "etag": None}
    restored = scratch / "case"
    store.restore(restored, scratch)
    with open_regular(restored, BREAKDOWN_RESULT) as stream:
        receipt = read_json_bytes(stream)
    if not isinstance(receipt, dict) or receipt.get("producer") != "coordinator-text-v1":
        return {"status": "worker"}
    restored.rename(destination)
    return {"status": "saved", "etag": store.etag, "saved_at": store.index["saved_at"]}


def save_coordinator_breakdown(store, case, expected, scratch):
    store.load(scratch)
    if store.etag != expected or not coordinator_breakdown_index(store.index):
        raise CheckpointConflict("The paper breakdown checkpoint changed before it could be saved.")
    baseline = store.index["files"]
    with tempfile.TemporaryFile(dir=scratch) as delta:
        emit_delta(case, baseline, delta)
        delta.seek(0)
        transfer = CheckpointParts(delta, store.store, scratch)
        files, requests = verify_transfer(transfer, baseline)
        if requests or set(files) not in ({BREAKDOWN_RESULT}, BREAKDOWN_FILES) or any(
                attributes[0] > 400_000 for attributes in files.values()):
            raise CheckpointError("The paper breakdown checkpoint has unexpected files.")
        with open_regular(case, BREAKDOWN_RESULT) as stream:
            stage = read_json_bytes(stream)
        if (not isinstance(stage, dict) or stage.get("producer") != "coordinator-text-v1" or stage.get("step") != 2
                or stage.get("ready") is not (set(files) == BREAKDOWN_FILES)):
            raise CheckpointError("The paper breakdown checkpoint does not match its stage receipt.")
        return {"saved_at": store.commit(transfer.finish() if files != baseline else [], files, scratch)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    pack = actions.add_parser("pack")
    pack.add_argument("case", type=Path)
    restore = actions.add_parser("restore")
    restore.add_argument("bucket")
    restore.add_argument("assessment")
    restore.add_argument("region")
    restore.add_argument("destination", type=Path)
    restore.add_argument("--final-only", action="store_true")
    for action in ("read-breakdown", "save-breakdown"):
        breakdown = actions.add_parser(action)
        breakdown.add_argument("bucket")
        breakdown.add_argument("assessment")
        breakdown.add_argument("region")
        breakdown.add_argument("directory", type=Path)
        if action == "save-breakdown":
            breakdown.add_argument("--etag")
    args = parser.parse_args()
    if args.action == "pack":
        emit_delta(args.case, read_json_bytes(sys.stdin.buffer), sys.stdout.buffer)
    elif args.action == "restore":
        store = Checkpoints(S3(args.bucket, args.assessment, args.region))
        with tempfile.TemporaryDirectory(dir=args.destination.parent) as temp:
            scratch = Path(temp)
            store.load(scratch)
            if (args.final_only and not store.index["final"]) or not store.index["deltas"]:
                return
            restored = scratch / "case"
            store.restore(restored, scratch)
            restored.rename(args.destination)
    else:
        store = Checkpoints(S3(args.bucket, args.assessment, args.region))
        with tempfile.TemporaryDirectory(dir=args.directory.parent) as temp:
            scratch = Path(temp)
            if args.action == "read-breakdown":
                result = read_coordinator_breakdown(store, args.directory, scratch)
            else:
                result = save_coordinator_breakdown(store, args.directory, args.etag, scratch)
            print(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except CheckpointError as error:
        print(error, file=sys.stderr)
        sys.exit(1)
    except (ValueError, OSError, tarfile.TarError):
        print("The checkpoint could not be read or written.", file=sys.stderr)
        sys.exit(1)
