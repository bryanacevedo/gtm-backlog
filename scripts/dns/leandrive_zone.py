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
import json, os, subprocess, sys, urllib.request, urllib.error
from pathlib import Path

PLAN = json.loads((Path(__file__).resolve().parents[2] / "docs" / "leandrive-io-dns.json").read_text())
ZONE = PLAN["zone"]
API = "https://api.cloudflare.com/client/v4"


def fqdn(name): return ZONE if name == "@" else f"{name}.{ZONE}"
def txt(v): return "".join(v.split('"')[1::2]) if '"' in v else v
def dig(server, name, typ):
    out = subprocess.run(["dig", "+norecurse" if server.startswith("ns") or "." in server and not server[0].isdigit() else "+recurse", "+short", f"@{server}", name, typ],
                         capture_output=True, text=True, timeout=20).stdout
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
            if typ in ("A", "CNAME") and name != ZONE and typ == "CNAME":
                # a CNAME query returns the CNAME itself; fine
                pass
            ok = g == values
            bad += not ok
            print(("ok   " if ok else "DIFF ") + f"{typ:5} {name:34} @{s}" + ("" if ok else f"\n       want {sorted(values)}\n       got  {sorted(g)}"))
    return bad


def cf(method, path, body=None):
    req = urllib.request.Request(API + path, method=method, headers={"Authorization": f"Bearer {os.environ['CLOUDFLARE_API_TOKEN']}", "Content-Type": "application/json"},
                                 data=json.dumps(body).encode() if body is not None else None)
    try:
        with urllib.request.urlopen(req, timeout=30) as r: return json.load(r)
    except urllib.error.HTTPError as e: return json.load(e)


def zone():
    d = cf("GET", f"/zones?name={ZONE}&account.id={os.environ['CLOUDFLARE_ACCOUNT_ID']}")
    if not d.get("success") or not d["result"]: sys.exit(f"zone {ZONE} not found in the account yet ({d.get('errors')}). Add the site in Cloudflare first.")
    return d["result"][0]


def apply():
    z = zone(); zid = z["id"]
    print("zone", z["status"], "nameservers:", ", ".join(z["name_servers"]))
    existing = cf("GET", f"/zones/{zid}/dns_records?per_page=200")["result"]
    for r in PLAN["records"]:
        name = fqdn(r["name"]); payload = {"type": r["type"], "name": name, "content": r["content"], "ttl": 1}
        if r["type"] in ("A", "CNAME"): payload["proxied"] = False
        if r["type"] == "MX": payload["priority"] = r["priority"]
        match = [e for e in existing if e["type"] == r["type"] and e["name"] == name and (r["type"] not in ("MX", "TXT", "A") or e["content"].strip('"') == r["content"])]
        if match:
            e = match[0]
            if r["type"] in ("A", "CNAME") and e.get("proxied"):
                print("fix  ", r["type"], name, "proxied -> DNS only"); out = cf("PATCH", f"/zones/{zid}/dns_records/{e['id']}", {"proxied": False})
            else: print("same ", r["type"], name); continue
        else:
            same_name = [e for e in existing if e["type"] == r["type"] and e["name"] == name and r["type"] in ("CNAME",)]
            if same_name: print("fix  ", r["type"], name, "content"); out = cf("PUT", f"/zones/{zid}/dns_records/{same_name[0]['id']}", payload)
            else: print("add  ", r["type"], name); out = cf("POST", f"/zones/{zid}/dns_records", payload)
        if not out.get("success"): sys.exit(f"FAILED {r['type']} {name}: {out.get('errors')}")
    extra = [(e["type"], e["name"], e["content"][:40]) for e in cf("GET", f"/zones/{zid}/dns_records?per_page=200")["result"]
             if (e["type"], e["name"]) not in {(r["type"], fqdn(r["name"])) for r in PLAN["records"]}]
    print("records in Cloudflare that are not in the plan (left alone):", extra or "none")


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
