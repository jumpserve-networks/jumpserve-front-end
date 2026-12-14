"""Execute a staged script with its declared guest interpreter."""

import argparse
import json
import os
from pathlib import Path
import sys


def invocation(script):
    with script.open("rb") as source:
        first = source.readline(256)
    if not first.startswith(b"#!"):
        return ["/bin/sh", str(script)]
    if not first.endswith(b"\n") and len(first) == 256:
        raise ValueError("The script interpreter declaration is too long.")
    parts = os.fsdecode(first[2:]).strip().split(maxsplit=1)
    if not parts or not parts[0].startswith("/"):
        raise ValueError("The script shebang must name an absolute interpreter path.")
    return [*parts, str(script)]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("script", type=Path)
    parser.add_argument("--record", type=Path)
    args = parser.parse_args()
    try:
        command = invocation(args.script)
        if args.record:
            args.record.write_text(json.dumps({"interpreter": command[:-1], "script": args.script.name}) + "\n")
        os.execv(command[0], command)
    except (OSError, ValueError) as error:
        print(f"Guest launcher: {error}", file=sys.stderr)
        return 126


if __name__ == "__main__":
    sys.exit(main())
