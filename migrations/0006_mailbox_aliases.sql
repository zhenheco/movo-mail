-- Movo Mail — mailbox aliases (0006)
--
-- An alias address (e.g. service@) delivers inbound mail into an existing target
-- mailbox instead of being forwarded to FALLBACK_FORWARD. Addresses are stored
-- normalized (lower(trim())), matching mailboxes.address. Triggers keep an alias
-- from ever shadowing a real mailbox address.

CREATE TABLE mailbox_aliases (
  address TEXT PRIMARY KEY CHECK (address = lower(trim(address))),
  mailbox_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);

CREATE TRIGGER mailbox_aliases_no_collision_insert
BEFORE INSERT ON mailbox_aliases
BEGIN
  SELECT RAISE(ABORT, 'alias collides with mailbox address')
  WHERE EXISTS (SELECT 1 FROM mailboxes WHERE address = NEW.address);
END;

CREATE TRIGGER mailbox_aliases_no_collision_update
BEFORE UPDATE OF address ON mailbox_aliases
BEGIN
  SELECT RAISE(ABORT, 'alias collides with mailbox address')
  WHERE EXISTS (SELECT 1 FROM mailboxes WHERE address = NEW.address);
END;
