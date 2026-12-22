"""Transfer bounded AWS requests and receipts over the existing worker session."""

import base64
from hashlib import sha256
import heapq
import json
import os
from pathlib import Path
import re
import stat
import sys
from tempfile import NamedTemporaryFile

CASE = Path("case")
LIMIT = 140 * 1024
RECEIPT_LIMIT = 6 * 1024 * 1024
TOKEN = re.compile(r"[a-f0-9]{64}")


def read_file(path, limit):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError("Expected a regular exchange file.")
        contents = stream.read(limit + 1)
    if len(contents) > limit:
        raise ValueError("AWS exchange file exceeds its transfer limit.")
    return contents


def main():
    root = CASE / "hosted-aws"
    inbox, outbox = root / "requests", root / "responses"
    action, *args = sys.argv[1:]
    if action == "list" and not args:
        pending = (path.stem for path in inbox.iterdir()
                   if path.suffix == ".json" and TOKEN.fullmatch(path.stem) and
                   not (outbox / path.name).exists())
        print(json.dumps(heapq.nsmallest(16, pending)))
        return
    if len(args) != 1 or not TOKEN.fullmatch(args[0]):
        raise ValueError("Expected an AWS request ID.")
    name = args[0] + ".json"
    if action == "read":
        request = read_file(inbox / name, LIMIT)
        protocol = read_file(CASE / "hosted-checkpoint" / "experiment-protocol.json", 2_000_000)
        pinned = read_file(CASE / "hosted-checkpoint" / "campaign-protocol.sha256", 65)
        if pinned.strip() != sha256(protocol).hexdigest().encode("ascii"):
            raise ValueError("The hosted protocol checkpoint is incomplete.")
        print(json.dumps({
            "request": base64.b64encode(request).decode("ascii"),
            "protocol": base64.b64encode(protocol).decode("ascii"),
        }))
    elif action == "write":
        receipt = sys.stdin.buffer.read(RECEIPT_LIMIT + 1)
        if len(receipt) > RECEIPT_LIMIT or json.loads(receipt).get("request_id") != args[0]:
            raise ValueError("The AWS receipt exceeds its limit or has the wrong identity.")
        with NamedTemporaryFile(dir=outbox, delete=False) as stream:
            temporary = Path(stream.name)
            try:
                stream.write(receipt)
                stream.close()
                temporary.replace(outbox / name)
            finally:
                temporary.unlink(missing_ok=True)
    else:
        raise ValueError("Unknown AWS exchange operation.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError) as error:
        sys.exit(str(error))
