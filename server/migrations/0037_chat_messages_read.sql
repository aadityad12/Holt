-- Chats of one project write to each other (docs/decisions/project-chats.md). A message is a note
-- in both chats. The agent of a chat was given those up to this seq of its chat_events.

ALTER TABLE agent_sessions ADD COLUMN messages_read INTEGER NOT NULL DEFAULT 0;
