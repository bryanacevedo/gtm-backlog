-- Files on a card: images and common documents. Only the details live here; the bytes sit in the file store (Cloudflare R2 on the
-- Worker, a folder on Node) under storage_key, never at a public address. The demo schema gets the table too and never uses it.

CREATE TABLE attachments (
  id           text PRIMARY KEY,
  item_id      text NOT NULL REFERENCES items(id),
  name         text NOT NULL CHECK (length(trim(name)) > 0),
  content_type text NOT NULL,
  size         integer NOT NULL CHECK (size > 0 AND size <= 10485760),
  storage_key  text NOT NULL UNIQUE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  created_by   text NOT NULL
);
CREATE INDEX attachments_item ON attachments (item_id, created_at);
