-- Up Migration
-- One search for the changes that caused an incident.
CREATE TABLE investigations (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  incident_id integer NOT NULL REFERENCES incidents (id),
  checks_hash text NOT NULL,
  status      text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'finished')),
  attempts    integer NOT NULL DEFAULT 0,
  outcome     text CHECK (outcome IN ('found', 'not_proven', 'not_reproduced')),
  summary     text,
  -- { guilty, unsure, ruledOut, services }, with change numbers.
  report      jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  started_at  timestamptz,
  finished_at timestamptz,
  CHECK ((status = 'finished') = (outcome IS NOT NULL)),
  CHECK ((outcome IS NULL) = (report IS NULL))
);
-- Never two at the same time for one incident, and a cause that was found is final.
CREATE UNIQUE INDEX one_investigation_per_incident
  ON investigations (incident_id, checks_hash) WHERE outcome IS NULL OR outcome = 'found';

-- The experiments it used, in order. Some may have been run earlier for another reason.
CREATE TABLE investigation_steps (
  id               integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  investigation_id integer NOT NULL REFERENCES investigations (id),
  experiment_id    integer NOT NULL REFERENCES experiments (id),
  purpose          text NOT NULL,
  UNIQUE (investigation_id, experiment_id)
);

CREATE FUNCTION refuse_finished_investigation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'investigation % is finished and read-only', OLD.id;
END $$;
CREATE TRIGGER finished_investigations_are_read_only
  BEFORE UPDATE OR DELETE ON investigations
  FOR EACH ROW WHEN (OLD.status = 'finished') EXECUTE FUNCTION refuse_finished_investigation();

-- Down Migration
DROP TABLE investigation_steps, investigations;
DROP FUNCTION refuse_finished_investigation;
