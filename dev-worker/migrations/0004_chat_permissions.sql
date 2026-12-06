-- Extra permissions a person has given the VEGR.AI chat itself (oauth/chat-permissions.js, 2026-12-06).
-- One row per person and permission; no row means not given. Ticked by the person under
-- Tilkoblinger in the chat, never by an assistant: no MCP tool writes here.
CREATE TABLE IF NOT EXISTS chat_permissions (
  user_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, scope)
);
