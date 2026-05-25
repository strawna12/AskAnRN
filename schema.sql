-- Run this once to set up your database.
-- In Railway: open your Postgres plugin → Query tab → paste and run.

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ─── SESSIONS ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS sessions (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  client_name     TEXT NOT NULL,
  client_email    TEXT NOT NULL,
  topic           TEXT,
  started_at      TIMESTAMPTZ DEFAULT NOW(),
  ended_at        TIMESTAMPTZ,
  duration_secs   INTEGER DEFAULT 0,
  total_cents     INTEGER DEFAULT 0,
  stripe_pi_id    TEXT,
  stripe_status   TEXT DEFAULT 'pending',
  status          TEXT DEFAULT 'active',  -- active | ended | abandoned
  created_at      TIMESTAMPTZ DEFAULT NOW()
);

-- ─── MESSAGES ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS messages (
  id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  session_id  UUID REFERENCES sessions(id) ON DELETE CASCADE,
  sender      TEXT NOT NULL,  -- 'client' | 'nurse'
  content     TEXT NOT NULL,
  sent_at     TIMESTAMPTZ DEFAULT NOW()
);

-- ─── NURSE NOTES (private, never shown to client) ─────────
CREATE TABLE IF NOT EXISTS nurse_notes (
  id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  session_id  UUID REFERENCES sessions(id) ON DELETE CASCADE,
  content     TEXT,
  updated_at  TIMESTAMPTZ DEFAULT NOW()
);

-- ─── INDEXES ──────────────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);
CREATE INDEX IF NOT EXISTS idx_sessions_status  ON sessions(status);
CREATE INDEX IF NOT EXISTS idx_sessions_email   ON sessions(client_email);
