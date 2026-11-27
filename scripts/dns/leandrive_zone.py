#!/usr/bin/env python3
"""leandrive.io DNS move, GoDaddy to Cloudflare (card BL-156). Stdlib only; needs `dig`.

  leandrive_zone.py live            compare docs/leandrive-io-dns.json with what GoDaddy's nameservers answer now
  leandrive_zone.py apply           (needs CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID) put the plan into the Cloudflare zone:
                                    create missing records, fix wrong ones, force every record to DNS only (grey cloud),
                                    never delete anything. Prints the zone's two nameservers.
  leandrive_zone.py cf              ask the zone's own Cloudflare nameservers for every record and compare with the plan.
                                    Run this BEFORE the nameserver change at GoDaddy: it proves mail and sites will answer.
  leandrive_zone.py after           after the change: ask public resolvers (1.1.1.1, 8.8.8.8) and compare with the plan.

Exit code 0 only when every record matches. Nothing here changes GoDaddy."""
import json, os, ssl, subprocess, sys, urllib.request, urllib.error
from pathlib import Path

PLAN = json.loads((Path(__file__).resolve().parents[2] / "docs" / "leandrive-io-dns.json").read_text())
ZONE = PLAN["zone"]
API = "https://api.cloudflare.com/client/v4"
try:  # python.org builds ship without the system CA list: use certifi, else the macOS bundle (as state_check.py does)
    import certifi; SSL = ssl.create_default_context(cafile=certifi.where())
except ImportError: SSL = ssl.create_default_context(cafile="/etc/ssl/cert.pem")


def fqdn(name): return ZONE if name == "@" else f"{name}.{ZONE}"
def txt(v): return "".join(v.split('"')[1::2]) if '"' in v else v
def dig(server, name, typ):
    """Authoritative servers (GoDaddy, Cloudflare) are asked without recursion; public resolvers (an IP address) with it."""
    flag = "+recurse" if server[0].isdigit() else "+norecurse"
    out = subprocess.run(["dig", flag, "+short", f"@{server}", name, typ], capture_output=True, text=True, timeout=20).stdout
    return [l.strip() for l in out.splitlines() if l.strip()]


def want():
    """{(type, fqdn): set of normalized values}"""
    w = {}
    for r in PLAN["records"]:
        v = f"{r['priority']} {r['content']}" if r["type"] == "MX" else r["content"]
        w.setdefault((r["type"], fqdn(r["name"])), set()).add(v)
    return w


def got(server, typ, name):
    vals = set()
    for l in dig(server, name, typ):
        if typ == "TXT": vals.add(txt(l))
        elif typ == "MX": p, h = l.split(); vals.add(f"{p} {h.rstrip('.')}")
        else: vals.add(l.rstrip("."))
    return vals


def compare(servers):
    bad = 0
    for (typ, name), values in sorted(want().items()):
        for s in servers:
            g = got(s, typ, name)
            ok = g == values
            bad += not ok
            print(("ok   " if ok else "DIFF ") + f"{typ:5} {name:34} @{s}" + ("" if ok else f"\n       want {sorted(values)}\n       got  {sorted(g)}"))
    return bad


def cf(method, path, body=None):
    req = urllib.request.Request(API + path, method=method, headers={"Authorization": f"Bearer {os.environ['CLOUDFLARE_API_TOKEN']}", "Content-Type": "application/json"},
                                 data=json.dumps(body).encode() if body is not None else None)
    try:
        with urllib.request.urlopen(req, timeout=30, context=SSL) as r: return json.load(r)
    except urllib.error.HTTPError as e: return json.load(e)


def zone():
    d = cf("GET", f"/zones?name={ZONE}&account.id={os.environ['CLOUDFLARE_ACCOUNT_ID']}")
    if not d.get("success") or not d["result"]: sys.exit(f"zone {ZONE} not found in the account yet ({d.get('errors')}). Add the site in Cloudflare first.")
    return d["result"][0]


def norm(e):
    """One comparable value for a Cloudflare record: TXT quotes and 255-byte splits removed, MX with its priority."""
    c = e["content"]
    if e["type"] == "TXT": c = txt(c) if '"' in c else c
    if e["type"] == "MX": return f"{e['priority']} {c.rstrip('.')}"
    return c.rstrip(".")


def apply():
    z = zone(); zid = z["id"]
    print("zone", z["status"], "nameservers:", ", ".join(z["name_servers"]))
    existing = cf("GET", f"/zones/{zid}/dns_records?per_page=500")["result"]
    for r in PLAN["records"]:
        name = fqdn(r["name"]); t = r["type"]
        value = f"{r['priority']} {r['content']}" if t == "MX" else r["content"]
        payload = {"type": t, "name": name, "content": r["content"], "ttl": 1}
        if t in ("A", "CNAME"): payload["proxied"] = False
        if t == "MX": payload["priority"] = r["priority"]
        here = [e for e in existing if e["type"] == t and e["name"] == name]
        exact = [e for e in here if norm(e) == value]
        if exact:
            e = exact[0]
            if t in ("A", "CNAME") and e.get("proxied"):
                print("fix  ", t, name, "proxied -> DNS only"); out = cf("PATCH", f"/zones/{zid}/dns_records/{e['id']}", {"proxied": False})
            else: print("same ", t, name, value[:40]); continue
        elif t in ("A", "CNAME") and len(here) == 1:  # one record of a single-valued type with the wrong content: correct it
            print("fix  ", t, name, "content", here[0]["content"], "->", r["content"]); out = cf("PUT", f"/zones/{zid}/dns_records/{here[0]['id']}", payload)
        else:
            print("add  ", t, name, value[:40]); out = cf("POST", f"/zones/{zid}/dns_records", payload)
        if not out.get("success"): sys.exit(f"FAILED {t} {name}: {out.get('errors')}")
    plan_vals = {(r["type"], fqdn(r["name"]), f"{r['priority']} {r['content']}" if r["type"] == "MX" else r["content"]) for r in PLAN["records"]}
    extra = [(e["type"], e["name"], norm(e)[:50]) for e in cf("GET", f"/zones/{zid}/dns_records?per_page=500")["result"]
             if (e["type"], e["name"], norm(e)) not in plan_vals]
    print("records in Cloudflare that are NOT in the plan (never deleted here; delete by hand if they are stray, e.g. a second SPF or a stale MX):", extra or "none")


def main(cmd):
    if cmd == "live": return compare(["ns11.domaincontrol.com", "ns12.domaincontrol.com"])
    if cmd == "after": return compare(["1.1.1.1", "8.8.8.8"])
    if cmd == "apply": apply(); return 0
    if cmd == "cf":
        z = zone(); print("zone", z["status"], z["name_servers"]); return compare([n.lower() for n in z["name_servers"]])
    sys.exit(__doc__)


if __name__ == "__main__":
    bad = main(sys.argv[1] if len(sys.argv) > 1 else "")
    sys.exit(1 if bad else 0)
