CREATE TABLE auth_sessions (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refresh_hash TEXT NOT NULL UNIQUE,
  mfa BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX sessions_user ON auth_sessions(user_id);
CREATE INDEX sessions_expiry ON auth_sessions(expires_at);
CREATE INDEX token_lookup ON email_tokens(token_hash);
CREATE UNIQUE INDEX single_admin ON users(role) WHERE role = 'ADMIN';
