-- Up Migration
-- One attempt to repair an incident whose cause was found.
CREATE TABLE repairs (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  investigation_id integer NOT NULL REFERENCES investigations (id),
  -- The version that failed. Fixes are made for this one.
  broken_sha       text NOT NULL,
  status           text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'finished')),
  attempts         integer NOT NULL DEFAULT 0,
  outcome          text CHECK (outcome IN ('fix_found', 'no_fix', 'stopped')),
  summary          text,
  chosen_fix_id    integer,
  created_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz,
  CHECK ((status = 'finished') = (outcome IS NOT NULL)),
  CHECK ((outcome IS NOT DISTINCT FROM 'fix_found') = (chosen_fix_id IS NOT NULL))
);
CREATE UNIQUE INDEX one_repair_per_cause
  ON repairs (investigation_id) WHERE outcome IS NULL OR outcome = 'fix_found';

CREATE TABLE fixes (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  repair_id   integer NOT NULL REFERENCES repairs (id),
  round       integer NOT NULL CHECK (round > 0),
  author      text NOT NULL,
  explanation text NOT NULL,
  patch       bytea, -- empty if the suggestion broke a rule
  files       text[] NOT NULL,
  lines       integer NOT NULL,
  -- REFUSED: broke a rule, or the AI gave no answer. NOT_NEEDED: a smaller fix already passed.
  result      text CHECK (result IN ('PASS', 'FAIL', 'INCONCLUSIVE', 'REFUSED', 'NOT_NEEDED')),
  summary     text,
  stages      jsonb NOT NULL DEFAULT '[]',
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (repair_id, round, author),
  CHECK ((result IS NULL) = (summary IS NULL)),
  CHECK (patch IS NOT NULL OR result = 'REFUSED')
);
ALTER TABLE repairs ADD FOREIGN KEY (chosen_fix_id) REFERENCES fixes (id);

-- Every paid call. The highest possible price is written down before the call, and
-- replaced by the real price after it. A crash in between can only count too much.
CREATE TABLE ai_calls (
  id             integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  repair_id      integer NOT NULL REFERENCES repairs (id),
  purpose        text NOT NULL,
  model          text NOT NULL,
  cost_micro_usd integer NOT NULL CHECK (cost_micro_usd >= 0), -- 1000000 is one dollar
  usage          jsonb, -- the tokens, once the call is over
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION refuse_finished_repair() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% % is finished and read-only', TG_ARGV[0], OLD.id;
END $$;
CREATE TRIGGER finished_repairs_are_read_only
  BEFORE UPDATE OR DELETE ON repairs
  FOR EACH ROW WHEN (OLD.status = 'finished') EXECUTE FUNCTION refuse_finished_repair('repair');
CREATE TRIGGER finished_fixes_are_read_only
  BEFORE UPDATE OR DELETE ON fixes
  FOR EACH ROW WHEN (OLD.result IS NOT NULL) EXECUTE FUNCTION refuse_finished_repair('fix');
CREATE TRIGGER finished_ai_calls_are_read_only
  BEFORE UPDATE OR DELETE ON ai_calls
  FOR EACH ROW WHEN (OLD.usage IS NOT NULL) EXECUTE FUNCTION refuse_finished_repair('AI call');

-- Down Migration
ALTER TABLE repairs DROP COLUMN chosen_fix_id;
DROP TABLE ai_calls, fixes, repairs;
DROP FUNCTION refuse_finished_repair;
