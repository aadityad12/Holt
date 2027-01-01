-- The pull request a chat was begun to review, as JSON: its key, the commit it was read at and the
-- branch it goes into. Such a chat has a copy of its own at that commit.

ALTER TABLE agent_sessions ADD COLUMN review TEXT;
