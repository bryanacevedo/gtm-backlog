# Roles and members

The real backlog has members. Bryan decides what is accepted. Everyone else, person or agent, works the cards they own. The public demo has no members and does not read this table.

## Data model

Migration `0007_members.sql`.

`members`

| Column | Meaning |
|---|---|
| `id` | `mb_` and 12 hex characters |
| `name` | Display name, 1 to 60 characters, unique ignoring case. This is the name on the activity log and the name matched against `items.owner`. |
| `email` | Lower-case Google address. Required for a person, empty for an agent, unique when set. |
| `kind` | `person` or `agent` |
| `role` | `owner` or `member` |
| `domains` | Domain names this member owns. A card's `team` value, exact spelling. |
| `avatar` | Optional https address or a JPEG/PNG data URL under 40 KB. Empty means initials. |
| `active` | False locks the member out. The row stays, and so does their history. |

`member_keys`

| Column | Meaning |
|---|---|
| `member_id` | The agent the key belongs to |
| `key_hash` | SHA-256 hex of the secret. The secret is never stored. |
| `prefix` | The first 8 characters, so a key can be recognised after it was shown. |
| `revoked_at` | Set when the key is revoked or replaced. A member has at most one live key. |

`events.member_id` points at the member who made the change. It is empty for older rows, for the demo, and for the shared `WRITE_KEY`. `events.actor` stays the words the activity feed shows: the member's name, or `script: <x-actor>` for the shared key. `events.kind` gains `comment`.

A card belongs to a member when `items.owner` matches their name (ignoring case) or `items.team` is one of their domains. Creating a request does not assign it. The owner assigns it, or the member already owns that domain.

## Permission matrix

Enforced in the API. The screen hides the same actions. The demo never consults the matrix: a visitor can still do everything the demo does today.

| Action | Owner | Member, on a card they own | Member, on any other card | Shared `WRITE_KEY` (deprecated) |
|---|---|---|---|---|
| Create a request (lands in Triage) | yes | yes | yes | yes |
| Comment on a card | yes | yes | yes | yes |
| Accept, merge or decline in Triage | yes | no | no | yes |
| Set the score or the decision note while the card is in Triage | yes | no | no | yes |
| Move a card between later stages, including decline or retire with a reason | yes | yes | no | yes |
| Edit a card, including what was done | yes | yes | no | yes |
| Log a result or a check (`Name: pass` or `Name: fail`) | yes | yes | no | yes |
| Add or remove a link or a file | yes | yes | no | yes |
| Settings, domains, touches, accent, glyphs | yes | no | no | yes |
| Add or change members, create or revoke a key | yes | no | no | yes |

A move that leaves Triage is an accept, a merge or a decline, whoever owns the card. The score and the decision note on a card still in Triage are the same decision, so a member cannot set them. They may still correct the title, the problem and the other descriptive fields of a card they own. A member who owns a card in Idea, Building or Live can move it, write what was done, and record a check. They cannot take a card they do not own by editing its owner or its domain: the check uses the card as it is.

An agent cannot be an owner. Direction stays with a person, and an agent's key cannot create members or mint keys even if a row was marked owner.

The backlog always keeps one active owner. The first member has to be an owner. The last active owner cannot be demoted or deactivated. That check locks the active owner rows, in id order, so two demotions at once cannot both pass.

Until that first owner exists, an allowlisted Google sign-in still has owner powers, which is how Bryan adds himself. After an owner exists, an allowlisted address with no member row can read the real backlog and cannot change it.

## API and auth

People sign in with Google, as now. The allowlist still decides who may sign in. The member row decides what they may do. The session is matched to `members.email`. The activity log uses the member's name, not the browser's `x-actor` header.

Agents send their own secret:

- `x-member-key: <secret>`, or
- `x-write-key: <secret>` when it is not the shared key

A wrong secret is refused (401) and is never treated as a demo visitor. The header does not need `x-actor`; the member is the actor. One agent's key can be created, replaced or revoked without touching any other key. The plaintext is returned once, in the response that created it, and is not logged.

`WRITE_KEY` with `x-write-key` and `x-actor` still reaches the real space as an owner. The log stays `script: <x-actor>` and `member_id` stays empty. This is deprecated: create a key per agent and stop using the shared key. Unset `WRITE_KEY` when nothing still sends it. Until then it keeps working.

| Call | Who | What |
|---|---|---|
| `GET /api/members` | owner | Every member, and the live key's prefix. No hash, no secret. |
| `GET /api/members` | member | Their own row only. |
| `POST /api/members` | owner | `{ name, kind, role, email?, domains?, avatar? }` |
| `PATCH /api/members/:id` | owner | Name, role, domains, avatar, active. Kind stays. |
| `POST /api/members/:id/key` | owner | New secret for an agent. Replaces the live key. `{ key, prefix }` once. |
| `DELETE /api/members/:id/key` | owner | Revokes the live key. |
| `POST /api/items/:id/comments` | member or owner | `{ text }`. Any card. An event of kind `comment`. |
| `POST /api/items/:id/checks` | owner, or member who owns the card | `{ name, verdict, note? }`. A `logged` event, `Name: pass` or `Name: fail`, which is the card's latest check. |

`GET /api/state` adds `meta.access`: `{ enforce, role, member }`. `enforce` is false for the demo, for the shared key, and while no owner exists. The screen treats that as full access. `member` is null until the caller has a row.

Member changes are settings events on the activity log, attributed to the member who made them.

## Migration and rollback

The migration adds the two tables, `events.member_id` (empty on old rows) and the `comment` kind. It does not rewrite items. The demo reload truncates the new tables with the rest, so the sample stays empty of members.

Apply it to both databases before deploying the Worker that reads `member_id`. `/api/state` reads that column in the demo and in the real space, so a demo database without the migration fails the page load. The old Worker ignores the new tables. The new Worker fails `/api/state` if the column is missing.

```bash
DATABASE_URL="$GTM_BACKLOG_DATABASE_URL" npm run migrate          # real, schema public
DATABASE_URL="$GTM_BACKLOG_DEMO_DATABASE_URL" npm run migrate     # demo role, schema demo
```

Do not point the demo URL at `public`.

Rollback without deleting history: deploy the previous Worker. The new tables can stay; the previous Worker does not read them. To remove them:

```sql
DELETE FROM events WHERE kind = 'comment';
ALTER TABLE events DROP CONSTRAINT events_kind_check;
ALTER TABLE events ADD CONSTRAINT events_kind_check
  CHECK (kind IN ('created', 'triaged', 'moved', 'edited', 'logged', 'settings'));
ALTER TABLE events DROP COLUMN member_id;
DROP TABLE member_keys;
DROP TABLE members;
DELETE FROM schema_migrations WHERE name = '0007_members.sql';
```

Keys cannot be recovered after a drop. Create them again. `WRITE_KEY` is unchanged by the migration, so scripts keep working through the rollback.
