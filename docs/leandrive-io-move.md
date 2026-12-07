# leandrive.io: GoDaddy DNS to Cloudflare, and the Backlog at backlog.leandrive.io (card BL-156)

> Superseded 2026-12-07: leandrive.io now runs as the Cloudflare Worker `leandrive-site` from `~/Developer/leandrive-grok-baseline`. This plan describes the move as of 2026-11-27.

Status 2026-11-27: prepared and goldfish-reviewed, nothing live changed. GoDaddy stays registrar and DNS host until Bryan changes the nameservers.

## What must not break
Mail for bryan@leandrive.io (Google Workspace), the Vercel sites leandrive.io, www and dash, and the GoDaddy Pay Links host pay.

## The record set the Cloudflare zone must hold
Source of truth: `docs/leandrive-io-dns.json`, generated from GoDaddy's own nameservers (ns11/ns12.domaincontrol.com) by `scripts/dns/gen_plan.py` on 2026-11-27, 14 records. Every record is DNS only (grey cloud); TTL Auto.

| Type | Name | Value | Why |
|---|---|---|---|
| A | @ | 76.76.21.21 | Vercel, leandrive.io |
| CNAME | www | cname.vercel-dns.com | Vercel |
| CNAME | dash | cname.vercel-dns.com | Vercel (dash.leandrive.io answers 401, by design) |
| CNAME | pay | paylinks.commerce.godaddy.com | GoDaddy Pay Links (found in certificate logs, not by guessing) |
| CNAME | 62036435 | google.com | Google verification CNAME; only visible in GoDaddy's DNS list, no probing finds a random label |
| MX | @ | 1 aspmx.l.google.com; 5 alt1.aspmx.l.google.com; 5 alt2.aspmx.l.google.com; 10 alt3.aspmx.l.google.com; 10 alt4.aspmx.l.google.com | Google mail |
| TXT | @ | v=spf1 include:_spf.google.com ~all | SPF |
| TXT | @ | google-site-verification=pg7hPwKAhazuVSIaVm-b-DaCCFGQyPed7gMMQVMN28Y | Google verification |
| TXT | _dmarc | v=DMARC1; p=none; rua=mailto:bryan@leandrive.io; ruf=mailto:bryan@leandrive.io; sp=none; adkim=s; aspf=s | DMARC |
| TXT | google._domainkey | the 2048-bit DKIM key (full text in the JSON) | DKIM, one value, Cloudflare splits it |

Deliberately not copied: `_domainconnect` (a GoDaddy-only helper CNAME). Added by the deploy, not by hand: `backlog` (Worker custom domain, proxied). No DNSSEC (no DS record at .io), no CAA, no AAAA at the apex.
Known blind spot: DNS has no zone listing, so names were found by asking GoDaddy for ~200 likely names plus certificate-transparency logs (dash, n8n, pay, www). `n8n` had a certificate once and has no record now. Cloudflare's own scan on adding the site is a second net; the JSON `extra` check in `apply` prints anything it imports that is not in the plan.

## Order (nothing before step 4 changes live behaviour)
1. Bryan: add leandrive.io as a site in Cloudflare (Free). The API token cannot create zones (missing `account.zone.create`).
2. Claude: `leandrive_zone.py apply` fills the zone and forces every record to DNS only, then `leandrive_zone.py cf` asks the zone's Cloudflare nameservers for every record and must print all `ok`.
3. Bryan, Google: add `https://backlog.leandrive.io/auth/google/callback` as a second redirect URI on the OAuth client "GTM Backlog web" (project gtm-backlog). Keep the workers.dev one.
4. Bryan, GoDaddy: replace the two nameservers with the two Cloudflare gave. Mail keeps flowing because the records are identical and were checked first.
5. When the zone shows Active: Claude merges branch `bl156/cutover` (custom domain in `wrangler.toml`, `PUBLIC_URL`), runs `npm run deploy`, then `leandrive_zone.py after` and checks https://backlog.leandrive.io, a Google sign-in, and a mail test.

## Rollback
Before activation: delete the Cloudflare site, nothing else changed. After the nameserver change: put GoDaddy's nameservers back (ns11.domaincontrol.com and ns12.domaincontrol.com). GoDaddy's zone was never edited, so it answers again, but resolvers that cached Cloudflare's NS set (86400 s TTL) can keep asking Cloudflare for up to 24 h: so a rolled-back zone stays in Cloudflare, untouched, for at least 48 h, and the plan's records stay in it. The .io parent NS TTL is 3600 s. Worker: `git revert` the cutover commit and `npm run deploy`; https://gtm-backlog.leandrive.workers.dev keeps working throughout (`workers_dev = true`).
Do not click Cloudflare's Email Routing onboarding (it rewrites the MX records).

## Checks added by the goldfish review (2026-11-27)
- After step 1, test the token's scope: DNS edit on the new zone (`apply` needs it) and Workers custom domains (`wrangler deploy` needs it). If either fails, do that part in the dashboard.
- Cloudflare's nameservers must answer for a Pending zone; if `cf` gets no answer it stalls safely and nothing live changed.
- After the deploy, wait for the certificate (a few minutes) before the Google sign-in test.
- Google may also want leandrive.io under Authorized domains on the consent screen; check when adding the redirect URI.
- Cloudflare's scan imports `_domainconnect` as an extra; harmless, delete it.

## Sign-in after the move
`PUBLIC_URL` is one value, so after the cutover the Google sign-in works on backlog.leandrive.io and the real space on workers.dev stops signing in (the demo there stays open; script writes with WRITE_KEY still work on both hosts).

## Done on 2026-11-27 (with Bryan's go, in his Chrome)
Cloudflare zone created (Free), 14 records in place, all DNS only, `leandrive_zone.py cf` ok on both Cloudflare nameservers (ara, rocky). The API token has no DNS rights (`apply` cannot be used; the dashboard was). Open: GoDaddy nameserver Save needs Bryan's authenticator code; Google redirect URI needs the leandrive.io Google account sign-in.
