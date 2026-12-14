#!/usr/bin/env python3
"""Run a staged network experiment in an offline, disposable Linux guest."""

import argparse
import shutil
import stat
import subprocess
import tempfile
import time
from pathlib import Path


IMAGE = Path("/opt/jumpserve-linux-testbed")
MAX_TRIAL_SECONDS = 48 * 60 * 60


def paths(inputs, output):
    workspace = Path.cwd().resolve()
    inputs, output = inputs.resolve(strict=True), output.resolve()
    if not inputs.is_dir() or not inputs.is_relative_to(workspace) or not output.is_relative_to(workspace):
        raise ValueError("Use input and output directories under the current assessment directory.")
    if output.is_relative_to(inputs) or inputs.is_relative_to(output):
        raise ValueError("Use separate, nonoverlapping input and output directories.")
    if "," in str(inputs) or "," in str(output):
        raise ValueError("Testbed paths must be free of commas.")
    script = inputs / "run.sh"
    if not stat.S_ISREG(script.lstat().st_mode):
        raise ValueError("The input directory must contain a regular run.sh file.")
    return inputs, output


def boot(inputs, output, timeout, accelerator, disk, writable):
    root_options = "rw jumpserve.writable=1" if writable else "ro"
    command = [
        "qemu-system-x86_64", "-no-user-config", "-nodefaults",
        "-machine", f"q35,accel={accelerator}", "-cpu", "host" if accelerator == "kvm" else "max",
        "-m", "768", "-smp", "2",
        "-display", "none", "-monitor", "none", "-serial", "stdio", "-no-reboot",
        "-nic", "none", "-kernel", str(IMAGE / "vmlinuz"), "-initrd", str(IMAGE / "initrd"),
        "-append", f"root=/dev/vda {root_options} console=ttyS0 init=/usr/local/sbin/jumpserve-guest-init",
        "-drive", disk,
        "-virtfs", f"local,path={inputs},mount_tag=input,security_model=none,readonly=on",
        "-virtfs", f"local,path={output},mount_tag=output,security_model=none",
    ]
    with tempfile.TemporaryFile() as console:
        try:
            guest = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=console,
                                   stderr=subprocess.STDOUT, timeout=timeout)
        finally:
            console.seek(0)
            with (output / "boot.log").open("xb") as evidence:
                shutil.copyfileobj(console, evidence)
    code_path = output / "exit-code"
    if guest.returncode or not stat.S_ISREG(code_path.lstat().st_mode) or code_path.stat().st_size > 4:
        raise ValueError("The Linux guest did not record a completed workload.")
    status = int(code_path.read_text())
    if not 0 <= status <= 255:
        raise ValueError("The Linux guest returned an invalid workload exit code.")
    return status


def run(inputs, output, timeout, accelerator):
    output.mkdir(mode=0o700)
    base = IMAGE / "root.ext4"
    writable = (inputs / "setup.sh").is_file() or (inputs / "packages").is_dir()
    if not writable:
        return boot(inputs, output, timeout, accelerator, f"file={base},if=virtio,format=raw,readonly=on", False)
    deadline = time.monotonic() + timeout
    # Only the disposable trial gets a writable disk. The baked guest is the immutable backing image.
    with tempfile.TemporaryDirectory(prefix=".testbed-disk-", dir=output.parent) as scratch:
        overlay = Path(scratch) / "root.qcow2"
        subprocess.run(["qemu-img", "create", "-q", "-f", "qcow2", "-F", "raw", "-b", str(base), str(overlay), "8G"],
                       stdin=subprocess.DEVNULL, check=True, timeout=timeout)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise subprocess.TimeoutExpired("qemu-system-x86_64", timeout)
        return boot(inputs, output, remaining, accelerator, f"file={overlay},if=virtio,format=qcow2", True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("inputs", type=Path, help="staging directory containing run.sh and its inputs")
    parser.add_argument("output", type=Path, help="new directory for raw evidence and boot and workload logs")
    parser.add_argument("--accelerator", choices=("tcg", "kvm"), default="tcg", help="Explicit CPU virtualization mode")
    parser.add_argument("--timeout", type=int, default=300, help="wall-clock seconds, including boot (1–172800)")
    args = parser.parse_args()
    if not 1 <= args.timeout <= MAX_TRIAL_SECONDS:
        parser.error("--timeout must be between 1 and 172800 seconds.")
    try:
        return run(*paths(args.inputs, args.output), args.timeout, args.accelerator)
    except subprocess.TimeoutExpired:
        parser.exit(124, "The Linux guest exceeded its time limit. See boot.log and saved evidence.\n")
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"Linux testbed: {error}\n")


if __name__ == "__main__":
    raise SystemExit(main())
