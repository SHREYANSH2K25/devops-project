-- Up Migration
CREATE TABLE experiments (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id  integer NOT NULL REFERENCES projects (id),
  -- What was tested. These five together identify a combination.
  base_sha    text NOT NULL,
  change_ids  text[] NOT NULL, -- sorted
  services    text[] NOT NULL, -- sorted; empty means the entire app
  checks_hash text NOT NULL,
  status      text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'finished')),
  attempts    integer NOT NULL DEFAULT 0,
  -- What was seen. Whether a failure is THE failure depends on the incident, so
  -- PASS, FAIL and INCONCLUSIVE are worked out when an experiment is read.
  outcome     text CHECK (outcome IN ('passed', 'failed', 'unclear')),
  fingerprint text,
  summary     text,
  -- True if trying again could give an answer, for example after a time limit.
  retryable   boolean NOT NULL DEFAULT false,
  duration_ms integer,
  log         text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  CHECK ((status = 'finished') = (outcome IS NOT NULL)),
  CHECK ((outcome = 'failed') = (fingerprint IS NOT NULL)),
  CHECK (NOT retryable OR outcome = 'unclear')
);

-- The same combination never runs twice, unless the first try could not tell.
CREATE UNIQUE INDEX one_experiment_per_combination
  ON experiments (project_id, base_sha, change_ids, services, checks_hash) WHERE NOT retryable;

-- Results are evidence. Once finished, not even BlackBox can change them.
CREATE FUNCTION refuse_finished_experiment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'experiment % is finished and read-only', OLD.id;
END $$;
CREATE TRIGGER finished_experiments_are_read_only
  BEFORE UPDATE OR DELETE ON experiments
  FOR EACH ROW WHEN (OLD.status = 'finished') EXECUTE FUNCTION refuse_finished_experiment();

-- Down Migration
DROP TABLE experiments;
DROP FUNCTION refuse_finished_experiment;
