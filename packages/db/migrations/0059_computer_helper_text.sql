-- The seeded "Computer helper" bot still described Ask → Computers (removed 18 Dec 2026). Rewrite its text only
-- where it is still one of our old defaults, never an admin's own words.
UPDATE "bots" SET "instructions" = 'Uses its own computer for tasks people ask for in its chat, and for skill checks and teaching. Anything that sends, submits, books, deletes or signs in waits for a person.'
WHERE "name" = 'Computer helper' AND "instructions" IN ('Uses the workspace''s agent computer for tasks people start in Ask → Computers. Anything that sends, submits, books, deletes or signs in waits for a person.', 'Uses the workspace''s agent computer for tasks started outside a bot''s chat (skill checks and teaching). Anything that sends, submits, books, deletes or signs in waits for a person.');
