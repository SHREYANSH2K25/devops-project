-- Up Migration
CREATE TABLE projects (
  id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name       text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- A stretch of commits that BlackBox has read. The first one, 'baseline', is the
-- starting version and has no changes.
CREATE TABLE pushes (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id    integer NOT NULL REFERENCES projects (id),
  source        text NOT NULL CHECK (source IN ('baseline', 'webhook', 'sync')),
  base_sha      text NOT NULL,
  head_sha      text NOT NULL,
  -- True when a force-push replaced commits we had already read.
  rewritten     boolean NOT NULL DEFAULT false,
  ignored_files jsonb NOT NULL DEFAULT '[]',
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Every message from GitHub, saved before any work is done, so a crash loses nothing.
CREATE TABLE deliveries (
  id          text PRIMARY KEY,
  project_id  integer NOT NULL REFERENCES projects (id),
  head_sha    text NOT NULL,
  status      text NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'done', 'failed')),
  error       text,
  push_id     integer REFERENCES pushes (id),
  received_at timestamptz NOT NULL DEFAULT now()
);

-- One change is the part of one commit that touches one service and has one type.
CREATE TABLE changes (
  id             text PRIMARY KEY,
  project_id     integer NOT NULL REFERENCES projects (id),
  number         integer NOT NULL,
  push_id        integer NOT NULL REFERENCES pushes (id),
  commit_sha     text NOT NULL,
  commit_message text NOT NULL,
  committed_at   timestamptz NOT NULL,
  service        text NOT NULL,
  type           text NOT NULL CHECK (type IN ('code', 'config', 'database', 'dependency', 'docker')),
  files          jsonb NOT NULL,
  -- Raw bytes, because a source file is not always valid UTF-8 text.
  patch          bytea NOT NULL,
  -- False when the change resolves a merge conflict and cannot be applied alone.
  replayable     boolean NOT NULL,
  UNIQUE (project_id, number),
  UNIQUE (project_id, commit_sha, service, type)
);

CREATE TABLE deployments (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id  integer NOT NULL REFERENCES projects (id),
  commit_sha  text NOT NULL,
  status      text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed')),
  error       text,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE UNIQUE INDEX one_running_deployment ON deployments (project_id) WHERE status = 'running';

-- What each deployment added to, or removed from, the running app.
CREATE TABLE deployment_changes (
  deployment_id integer NOT NULL REFERENCES deployments (id),
  change_id     text NOT NULL REFERENCES changes (id),
  effect        text NOT NULL CHECK (effect IN ('added', 'removed')),
  PRIMARY KEY (deployment_id, change_id)
);

-- Down Migration
DROP TABLE deployment_changes, deployments, changes, deliveries, pushes, projects;
