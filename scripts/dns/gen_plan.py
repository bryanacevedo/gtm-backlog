#!/usr/bin/env python3
"""Writes docs/leandrive-io-dns.json from GoDaddy's authoritative answers (ns11.domaincontrol.com), so the plan is copied from
the live zone, never typed. Run once; the file is then the contract that check/apply compare against."""
import json, subprocess, sys
NS = "ns11.domaincontrol.com"
def dig(name, typ):
    out = subprocess.run(["dig", "+norecurse", "+short", f"@{NS}", name, typ], capture_output=True, text=True, timeout=20).stdout
    return [l.strip() for l in out.splitlines() if l.strip()]
def txt(v):  # '"a" "b"' -> 'ab' (one TXT value; Cloudflare re-splits at 255 bytes)
    return "".join(p for p in v.split('"')[1::2])
recs = []
for v in dig("leandrive.io", "A"): recs.append({"type": "A", "name": "@", "content": v, "proxied": False})
for h in ("www", "dash", "pay", "62036435"):  # pay: GoDaddy Pay Links (certificate logs); 62036435: Google verification CNAME, only visible in the GoDaddy DNS list
    for v in dig(f"{h}.leandrive.io", "CNAME"): recs.append({"type": "CNAME", "name": h, "content": v.rstrip("."), "proxied": False})
for v in dig("leandrive.io", "MX"):
    p, host = v.split(); recs.append({"type": "MX", "name": "@", "content": host.rstrip("."), "priority": int(p)})
for v in dig("leandrive.io", "TXT"): recs.append({"type": "TXT", "name": "@", "content": txt(v)})
for n in ("_dmarc", "google._domainkey"):
    for v in dig(f"{n}.leandrive.io", "TXT"): recs.append({"type": "TXT", "name": n, "content": txt(v)})
json.dump({"zone": "leandrive.io", "source": f"authoritative answers from {NS}", "records": recs}, open(sys.argv[1], "w"), indent=2)
print(len(recs), "records")
