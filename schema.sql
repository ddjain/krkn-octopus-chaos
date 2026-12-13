CREATE TABLE IF NOT EXISTS leaderboard (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  generation integer NOT NULL DEFAULT 1
);
INSERT INTO leaderboard (singleton) VALUES (true) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS guests (
  id uuid PRIMARY KEY,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
  id uuid PRIMARY KEY,
  guest_id uuid NOT NULL,
  generation integer NOT NULL,
  nickname text NOT NULL,
  rules_version integer NOT NULL,
  state jsonb NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'verified', 'held')),
  last_batch jsonb,
  input_digest text NOT NULL DEFAULT '',
  started_ms bigint NOT NULL,
  updated_ms bigint NOT NULL,
  paused_ms bigint,
  pause_total_ms bigint NOT NULL DEFAULT 0,
  score integer CHECK (score >= 0),
  finished_at timestamptz,
  review_reason text
);

CREATE INDEX IF NOT EXISTS runs_guest_active
  ON runs (guest_id, updated_ms) WHERE status IN ('active', 'paused');
CREATE INDEX IF NOT EXISTS runs_leaderboard
  ON runs (generation, guest_id, score DESC, finished_at, id) WHERE status = 'verified';
CREATE INDEX IF NOT EXISTS runs_repeated_inputs
  ON runs (generation, input_digest) WHERE finished_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS prize_contacts (
  run_id uuid PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  email text NOT NULL
);

CREATE TABLE IF NOT EXISTS leaderboard_resets (
  generation integer PRIMARY KEY,
  reset_at timestamptz NOT NULL DEFAULT now(),
  removed_results integer NOT NULL
);
