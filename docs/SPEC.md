# gtm-backlog: product spec

## The job

A GTM engineering team gets more requests than it can build. Sales, marketing, partnerships and RevOps each ask for "a quick automation". Nobody can see what is queued, what is being built or what shipped, and when leadership asks what GTM engineering did this month, there is no answer ready.

gtm-backlog is the single place where those requests land, get ranked by what they are worth to revenue, move from idea to live, and keep reporting what they did after they shipped.

The test for every screen: **a sales leader opens it cold and in 10 seconds knows what is being built, why that and not something else, and what shipped last month.**

## Who uses it

- **Requester** (an SDR manager, a marketer): submits a request and follows it on its page.
- **GTM engineer** (the owner): triages, scores, moves items, links the system that shipped, logs results.
- **Leader**: reads the Queue and Shipped.

The demo has no accounts: the app asks for a display name once, keeps it in the browser and sends it with every write, and the activity log records it. The real backlog is behind Google sign-in for an allowlist. A member row then says whether that person is the owner or a member, and which domains they own; an agent signs with its own key instead of Google. The log records the member. The shared `WRITE_KEY` still writes as an owner and is deprecated. See [ROLES.md](ROLES.md).

## One object, seven stages

A request and a backlog item are the same record. Submitting a request creates an item in `triage`. Triage accepts it into `idea` with a first score, declines it with a reason, or merges it into another item (declined, pointing at the item that covers it).

| From | Allowed moves |
|---|---|
| triage | idea, declined |
| idea | building, parked, declined, triage |
| parked | idea, building, declined |
| building | idea, parked, live, declined |
| live | building, retired |
| declined | triage, idea (restore, from Archive) |
| retired | live (revive, from Archive) |

- Going **live** needs a link to the shipped system. The first time an item goes live, `live_at` is set.
- **Declining** or **retiring** needs a reason, which the requester sees.
- **Parking** (added 2026-12-07) needs a note saying what the item waits on, outside the team. The server appends it to the decision note as "Parked YYYY-MM-DD: ...". Parked items are not counted as open work in the Queue or the team counts.
- The rules live once in `src/shared/domain.ts`. The API enforces them, the app uses the same code to move cards before the server confirms, and the database enforces the two that matter most as `CHECK` constraints.

## Score

**Score = impact × reach × (confidence ÷ 100) ÷ effort**

| Input | Type | Meaning |
|---|---|---|
| impact | 1 to 5 | 1 a convenience · 2 saves a team time · 3 improves a pipeline input · 4 creates or protects pipeline · 5 moves bookings this quarter |
| reach | number | accounts affected per week (one unit for every item, so scores compare) |
| confidence | 50, 80 or 100 | percent sure the impact is real |
| effort | days | engineering days to ship |

Nobody types a score. The app ranks with a shared function, and Postgres carries the same formula as a generated column (a test proves they agree). It is relative: it ranks items against each other and means nothing alone. If any input is missing, the item is "Unscored" and ranks after every scored item, oldest first.

**Every number carries its source and its age.** Score inputs record who set them and when. A score nobody has confirmed in 60 days renders faded and says so; saving the score again, even unchanged, confirms it. A shipped result carries its measurement date.

**Silent:** a live item with no logged result for 30 days, counted from its last result or from going live. Silent items are marked on the Board and on Shipped.

## Domains, attachments

- **Domains.** The demo groups requests by team. The real backlog is one person's, so it groups by domain (Desks, GTM Backlog, Job search, Leandrive, Portfolio and content, Terms of the World, Ways of working): the same field (`team`), another list and other words, chosen by the space. The server validates against the space's own list. In the real space the lists are stored settings (`domains`, `touches`; absent means the starting list: `DOMAINS`, `REAL_TOUCHES`), edited through `PUT /api/settings/:key` (403 in the demo; 409 when removing a listed value that cards still use) and `POST /api/lists/:kind/rename` (real only; moves the cards, merges on a name that exists, logs one event per card). A card may carry any listed value plus the ones it already has. Touches are free text of 1 to 40 characters, unique ignoring case, at most 40 in a list.
- **Attachments (real space only).** A card holds up to 5 files, 10 MB each, 200 MB in all: images (JPG, PNG, GIF, WebP, HEIC), PDF, Word, Excel, PowerPoint, text, CSV, Markdown. A file is what its first bytes say; SVG, HTML, scripts and archives are refused. Files are private (stored in R2 under a server-made key, read only through the API behind the sign-in; images show inline, everything else downloads; `nosniff` and a sandboxing CSP on every reply). Adding or removing a file is logged in the card's activity; removing a file deletes its bytes (the one place something is truly deleted). The demo stores no files.

## Views

| Key | View | What it is for |
|---|---|---|
| 1 | Triage | An inbox. Requests on the left, the decision on the right, with a live preview of where the request lands in the queue before anyone accepts it. `a` accept, `m` merge, `d` decline. |
| 2 | Queue | Everything in idea and building, ranked. Every score input has its own column. |
| 3 | Board | Idea, parked, building, live. Drag a card, or focus it and use the arrow keys. Moves apply instantly and roll back visibly if the server refuses. |
| 4 | Shipped | The leadership changelog, grouped by month, with each system's latest result. |
| 5 | Archive | Declined and retired requests by month, with the reason and a Restore button (declined back to Idea, retired back to Live). |
| | Item page | Every field edits in place, plus score, results and activity. |

## Design

Monochrome by default, in the language of current engineering tools.

- Color belongs to people (avatars) and to one accent, never to state. Teams are told apart by a glyph on an accent tile, not by color.
- Selection is a soft fill, never a colored edge. No pills for metadata, no uppercase labels.
- One action color, the accent: near-black unless an install sets its own. Hairline rings instead of heavy borders. Surfaces only where they group something real.
- Geist and Geist Mono, self-hosted. Every number is tabular; data numbers are mono.
- Motion only when state changes (150 to 280ms, ease-out): rows leave when accepted, the queue preview slides into its new order, the rank number ticks. Nothing moves at rest, and reduced-motion settings are respected.
- Alignment is measured, not eyeballed: `scripts/audit-layout.mjs` loads every view in a real browser at five widths and fails on misaligned columns, baselines, spilled text or sideways scroll.

## Not in v1

Multiple workspaces, and Jira or Linear sync. Roles are specified in [ROLES.md](ROLES.md). Claude can propose the four score inputs in triage (with `ANTHROPIC_API_KEY`); a person still accepts them. An LLM that drafts the problem statement from a Slack thread is a good v2. Slack intake (`/request`) is planned and out of scope until the core is proven.
