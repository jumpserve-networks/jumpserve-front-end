#!/bin/sh
set -eu

mountpoint -q /proc || mount -t proc proc /proc
mountpoint -q /sys || mount -t sysfs sysfs /sys
mount -t tmpfs -o mode=0755,nosuid,nodev,size=32m tmpfs /run
mount -t tmpfs -o mode=1777,nosuid,nodev,size=128m tmpfs /tmp
modprobe 9pnet_virtio
mount -t 9p -o trans=virtio,version=9p2000.L,ro input /input
mount -t 9p -o trans=virtio,version=9p2000.L,rw output /output

export JUMPSERVE_TESTBED_OUTPUT=/output
cd /input
install_dependencies() {
    if grep -qw 'jumpserve.writable=1' /proc/cmdline; then
        resize2fs /dev/vda || return
    fi
    if test -d /input/packages; then
        set -- /input/packages/*.deb
        if test -f "$1"; then
            printf '%s\n' '#!/bin/sh' 'exit 101' > /usr/sbin/policy-rc.d
            chmod 755 /usr/sbin/policy-rc.d
            mkdir -p /run/jumpserve-apt/sources
            : > /run/jumpserve-apt/sources.list
            DEBIAN_FRONTEND=noninteractive apt-get -y --no-install-recommends \
                -o Dir::Etc::sourcelist=/run/jumpserve-apt/sources.list \
                -o Dir::Etc::sourceparts=/run/jumpserve-apt/sources install "$@" || return
        fi
    fi
    if test -f /input/setup.sh; then
        /usr/bin/python3 /usr/local/sbin/jumpserve-guest-launch /input/setup.sh || return
    fi
    if test -d /input/packages || test -f /input/setup.sh; then
        dpkg-query -W -f='${Package}\t${Version}\n' > /output/guest-packages.tsv || return
    fi
}

status=0
install_dependencies > /output/setup.log 2>&1 || status=$?
if test "$status" -eq 0; then
    /usr/bin/python3 /usr/local/sbin/jumpserve-guest-launch /input/run.sh --record /output/launcher.json \
        > /output/stdout.log 2> /output/stderr.log || status=$?
fi
printf '%s\n' "$status" > /output/exit-code
sync
exec busybox poweroff -f
