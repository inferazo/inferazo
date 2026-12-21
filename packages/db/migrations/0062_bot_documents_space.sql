-- A document a bot uploads outside a space scope (its email attachments, filed by the inbound mail webhook) goes to
-- the bot's space, not General. Before this, such a document landed in General, where every member could list,
-- search, cite and download it even when the bot worked in a team or private space (fixed 18 Dec 2026; see
-- docs/DECISIONS.md "Documents follow the bot's space").
CREATE OR REPLACE FUNCTION fill_space_id() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE bid text;
BEGIN
  IF NEW.space_id IS NOT NULL AND NEW.space_id <> '' THEN RETURN NEW; END IF;
  NEW.space_id := NULL;
  IF TG_TABLE_NAME = 'bot_runs' THEN
    IF NEW.room_id IS NOT NULL THEN
      SELECT r.space_id INTO NEW.space_id FROM rooms r WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.room_id;
    END IF;
    bid := NEW.bot_id;
  ELSIF TG_TABLE_NAME = 'rooms' THEN bid := NEW.dm_bot_id;
  ELSIF TG_TABLE_NAME IN ('routines', 'pages', 'computers') THEN bid := NEW.bot_id;
  ELSIF TG_TABLE_NAME = 'memories' THEN
    IF NEW.owner_type = 'bot' THEN bid := NEW.owner_id; END IF;
  ELSIF TG_TABLE_NAME = 'docs' THEN
    IF NEW.created_by LIKE 'bot:%' THEN bid := substr(NEW.created_by, 5); END IF;
  ELSIF TG_TABLE_NAME = 'documents' THEN
    IF NEW.uploaded_by LIKE 'bot:%' THEN bid := substr(NEW.uploaded_by, 5); END IF;
  END IF;
  IF NEW.space_id IS NULL AND bid IS NOT NULL THEN
    SELECT b.space_id INTO NEW.space_id FROM bots b WHERE b.tenant_id = NEW.tenant_id AND b.id = bid;
  END IF;
  IF NEW.space_id IS NULL THEN NEW.space_id := general_space_id(NEW.tenant_id); END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
-- Attachments already filed into General by a bot of another space move to that bot's space. Only documents the
-- bot's own mail log names (bot_mail.attachments[].documentId), so nothing a person put in General moves. The search
-- index needs no change: it is filtered by the document ids the database lets a space read.
UPDATE "documents" d SET "space_id" = b."space_id"
  FROM "bot_mail" m
  JOIN "bots" b ON b."tenant_id" = m."tenant_id" AND b."id" = m."bot_id"
  WHERE m."tenant_id" = d."tenant_id"
    AND m."direction" = 'in'
    AND m."attachments" @> jsonb_build_array(jsonb_build_object('documentId', d."id"))
    AND d."uploaded_by" = 'bot:' || b."id"
    AND d."space_id" = general_space_id(d."tenant_id")
    AND b."space_id" <> d."space_id";
