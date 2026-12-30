-- Performance indexes for audit queries, session lists/usage catch-up,
-- pull request lists, and active auth session sweeps.

CREATE INDEX IF NOT EXISTS audit_action_id ON audit (action, id);
CREATE INDEX IF NOT EXISTS audit_result_id ON audit (result, id);
CREATE INDEX IF NOT EXISTS agent_sessions_started_id ON agent_sessions (started_at DESC, id);
CREATE INDEX IF NOT EXISTS agent_sessions_ended_at ON agent_sessions (ended_at) WHERE ended_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS scout_pulls_state_removed_added ON scout_pulls (state, removed_at, added_at);
CREATE INDEX IF NOT EXISTS sessions_active ON sessions (revoked_at) WHERE revoked_at IS NULL;
