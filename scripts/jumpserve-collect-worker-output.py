"""Stream completed worker output using ordinary files and directories."""

import argparse
import os
from pathlib import Path
from stat import S_ISDIR, S_ISREG
import sys
import tarfile


def open_regular(path, flags):
    return os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK)


def write_archive(output, roots, max_bytes, max_entries):
    entries = 0
    size = 0

    def add(archive, entry, source=None):
        nonlocal entries, size
        entries += 1
        size += entry.size
        if size > max_bytes or entries > max_entries:
            raise ValueError("EC2 stage output exceeds the transfer limit.")
        archive.addfile(entry, source)

    def add_path(archive, path):
        try:
            metadata = path.lstat()
        except FileNotFoundError:
            return
        entry = tarfile.TarInfo(path.as_posix())
        if S_ISDIR(metadata.st_mode):
            entry.type = tarfile.DIRTYPE
            entry.mode = 0o700
            add(archive, entry)
            for child in sorted(path.iterdir()):
                add_path(archive, child)
        elif S_ISREG(metadata.st_mode):
            # Transmit bytes for each regular path, including hardlinked names.
            # Live sockets, pipes and symbolic links never become archive entries.
            with open(path, "rb", opener=open_regular) as source:
                current = os.fstat(source.fileno())
                if not S_ISREG(current.st_mode) or (current.st_dev, current.st_ino) != (metadata.st_dev, metadata.st_ino):
                    raise ValueError("EC2 stage output changed during collection.")
                entry.mode = 0o600
                entry.size = current.st_size
                add(archive, entry, source)

    if Path("case").is_symlink():
        raise ValueError("EC2 stage case directory is a symbolic link.")
    with tarfile.open(fileobj=output, mode="w|gz") as archive:
        for root in roots:
            add_path(archive, Path(root))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("role", choices=("generator", "verifier"))
    parser.add_argument("max_bytes", type=int)
    parser.add_argument("max_entries", type=int)
    args = parser.parse_args()
    roots = ["build.log", "worker.log", f"case/{args.role}", f"case/{args.role}.log"]
    if args.role == "verifier":
        roots.extend(("case/preflight.log", "case/preflight.json"))
    else:
        roots.extend(("case/generator-repair.log", "case/generator-continuation.log",
                      "case/hosted-capabilities.json", "case/hosted-claim-recovery.json",
                      "case/hosted-finalization.json"))
    write_archive(sys.stdout.buffer, roots, args.max_bytes, args.max_entries)


if __name__ == "__main__":
    main()
