-- Up Migration
CREATE TABLE incidents (
  id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id      integer NOT NULL REFERENCES projects (id),
  fingerprint     text NOT NULL,
  summary         text NOT NULL,
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  failure_count   integer NOT NULL,
  opened_at       timestamptz NOT NULL DEFAULT now(),
  last_failed_at  timestamptz NOT NULL,
  resolved_at     timestamptz
);
-- The database itself guarantees one open incident per kind of failure.
CREATE UNIQUE INDEX one_open_incident ON incidents (project_id, fingerprint) WHERE status = 'open';

CREATE TABLE test_runs (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id    integer NOT NULL REFERENCES projects (id),
  result        text NOT NULL CHECK (result IN ('PASS', 'FAIL', 'INCONCLUSIVE')),
  reason        text,
  fingerprint   text,
  summary       text,
  started_at    timestamptz NOT NULL,
  duration_ms   integer NOT NULL,
  -- What was running at the time. A failed deployment counts, because it can
  -- leave the app half replaced.
  deployment_id integer REFERENCES deployments (id),
  -- { id, services, spans }, copied from Jaeger, which forgets.
  trace         jsonb,
  incident_id   integer REFERENCES incidents (id),
  CHECK ((result = 'FAIL') = (fingerprint IS NOT NULL))
);
CREATE INDEX test_runs_newest ON test_runs (project_id, id DESC);

ALTER TABLE incidents
  ADD COLUMN first_failed_run_id integer NOT NULL REFERENCES test_runs (id),
  ADD COLUMN last_good_run_id    integer REFERENCES test_runs (id);

-- Down Migration
ALTER TABLE test_runs DROP COLUMN incident_id;
DROP TABLE incidents, test_runs;
