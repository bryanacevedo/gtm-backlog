-- Parked (Bryan, 2026-12-07): work that was wanted, maybe started, and now waits on something (his answer, an event, a date).
-- It sits between Idea and Building in the enum order. Moving a card to Parked needs a reason, which the app adds to the card's
-- note with the date. A migration runs in one transaction, so nothing here may use the new value.
ALTER TYPE stage ADD VALUE IF NOT EXISTS 'parked' AFTER 'idea';
