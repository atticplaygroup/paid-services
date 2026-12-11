#!/usr/bin/env python3
"""Map local demo DNS names to each party's HTTPS Envoy in single-node Kind."""
import json
import re
import shlex
import subprocess
import sys


def output(*args):
    return subprocess.check_output(args, text=True)


def run(*args, **kwargs):
    subprocess.run(args, check=True, **kwargs)


context = output("kubectl", "config", "current-context").strip()
if not context.startswith("kind-"):
    raise SystemExit("Local provider routing requires a Kind cluster")
if len(output("kubectl", "get", "nodes", "-o", "name").splitlines()) != 1:
    raise SystemExit("Local provider routing requires a single Kind node")
domain = sys.argv[1]
if not re.fullmatch(r"[a-z0-9.-]+\.test", domain):
    raise SystemExit("Local provider routing requires a .test domain")

node = f"{context.removeprefix('kind-')}-control-plane"
iptables = ("docker", "exec", node, "iptables", "-t", "nat")
chain = "PAID_DEMOS_HTTPS"
existing = output(*iptables, "-S")
if f"-N {chain}\n" not in existing:
    run(*iptables, "-N", chain)

providers = ["index", "catalog", "storage", "exchange", "echo", "oci", "replica"]
routes = []
for number, provider in enumerate(providers, 10):
    service = f"paid-{provider}/public-envoy:https cluster IP"
    match = [shlex.split(line) for line in existing.splitlines() if line.startswith("-A KUBE-SERVICES ") and f'"{service}"' in line]
    if len(match) != 1 or not match[0][-1].startswith("KUBE-SVC-"):
        raise SystemExit(f"Missing HTTPS service route for {provider}")
    routes.append((provider, f"203.0.113.{number}", match[0][-1]))

run(*iptables, "-F", chain)
for _, address, target in routes:
    run(*iptables, "-A", chain, "-d", address, "-p", "tcp", "--dport", "443", "-j", target)
if f"-A PREROUTING -j {chain}\n" not in existing:
    run(*iptables, "-I", "PREROUTING", "1", "-j", chain)

coredns = ("kubectl", "-n", "kube-system")
original = output(*coredns, "get", "configmap", "coredns", "-o", "jsonpath={.data.Corefile}")
corefile = re.sub(r"(?ms)^    # PAID demo HTTPS routes\n.*?^    # End PAID demo HTTPS routes\n", "", original)
for provider in providers:
    for host in (f"{provider}.{domain}", f"account.{provider}.{domain}"):
        corefile = re.sub(rf"(?m)^    rewrite stop name exact {re.escape(host)} .*\n", "", corefile)
hosts = "\n".join(f"        {address} {provider}.{domain} account.{provider}.{domain}" for provider, address, _ in routes)
block = f"""    # PAID demo HTTPS routes
    rewrite stop name exact oidc.{domain} ingress-nginx-controller.ingress-nginx.svc.cluster.local answer auto
    hosts {{
{hosts}
        fallthrough
    }}
    # End PAID demo HTTPS routes
"""
if not corefile.startswith(".:53 {\n"):
    raise SystemExit("Unexpected Kind CoreDNS configuration")
corefile = corefile.replace(".:53 {\n", ".:53 {\n" + block, 1)
if corefile != original:
    patch = json.dumps({"data": {"Corefile": corefile}})
    run(*coredns, "patch", "configmap", "coredns", "--type=merge", "-p", patch)
    run(*coredns, "rollout", "restart", "deployment/coredns")
    run(*coredns, "rollout", "status", "deployment/coredns", "--timeout=90s")
