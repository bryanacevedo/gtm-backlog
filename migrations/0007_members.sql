-- Members of the real backlog, and a key per agent. The demo has the tables and never uses them.
-- The secret is not stored: member_keys keeps its SHA-256. events.member_id records who made a change.

CREATE TABLE members (
  id         text PRIMARY KEY,
  name       text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 60),
  email      text,
  kind       text NOT NULL CHECK (kind IN ('person', 'agent')),
  role       text NOT NULL CHECK (role IN ('owner', 'member')),
  domains    text[] NOT NULL DEFAULT '{}',
  avatar     text,
  active     boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT member_person_email CHECK (kind <> 'person' OR email IS NOT NULL),
  CONSTRAINT member_agent_email CHECK (kind <> 'agent' OR email IS NULL)
);
CREATE UNIQUE INDEX members_name_lower ON members (lower(name));
CREATE UNIQUE INDEX members_email_lower ON members (email) WHERE email IS NOT NULL;

CREATE TABLE member_keys (
  id         text PRIMARY KEY,
  member_id  text NOT NULL REFERENCES members(id),
  key_hash   text NOT NULL UNIQUE,
  prefix     text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE UNIQUE INDEX member_keys_one_live ON member_keys (member_id) WHERE revoked_at IS NULL;

ALTER TABLE events ADD COLUMN member_id text REFERENCES members(id);
ALTER TABLE events DROP CONSTRAINT events_kind_check;
ALTER TABLE events ADD CONSTRAINT events_kind_check
  CHECK (kind IN ('created', 'triaged', 'moved', 'edited', 'logged', 'settings', 'comment'));
