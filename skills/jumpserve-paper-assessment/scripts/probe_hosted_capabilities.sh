#!/bin/sh
# Approved capability probes for a disposable offline environment.
set -eu

if python3 -c 'import socket; socket.socket().close()' >/dev/null 2>&1; then
    printf 'python3\n'
fi
if iperf3 --version >/dev/null 2>&1; then
    printf 'iperf3\n'
fi
if ns3 --version >/dev/null 2>&1; then
    printf 'ns3\n'
fi
if command -v cc >/dev/null 2>&1; then
    probe_dir=$(mktemp -d)
    if printf 'int main(void) { return 0; }\n' | cc -x c - -o "$probe_dir/probe" >/dev/null 2>&1 &&
        "$probe_dir/probe"; then
        printf 'c-compiler\n'
    fi
    rm -rf "$probe_dir"
fi

namespace=jumpserve-capability-check
if ip netns add "$namespace" >/dev/null 2>&1; then
    trap 'ip netns delete "$namespace"' EXIT
    if ip -n "$namespace" link set lo up >/dev/null 2>&1; then
        printf 'network-namespaces\n'
        if ip netns exec "$namespace" tc qdisc replace dev lo root netem delay 1ms >/dev/null 2>&1 &&
            ip netns exec "$namespace" tc qdisc show dev lo 2>/dev/null | grep -q netem; then
            printf 'traffic-control\n'
        fi
        if ip netns exec "$namespace" tcpdump -i lo -L >/dev/null 2>&1; then
            printf 'packet-capture\n'
        fi
        if ip netns exec "$namespace" ethtool -k lo >/dev/null 2>&1; then
            printf 'interface-offloads\n'
        fi
    fi
fi
