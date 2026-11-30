CREATE TABLE pta_publication (
  id INTEGER PRIMARY KEY CHECK (id=1),
  revision TEXT NOT NULL,
  published_at TEXT NOT NULL
);
INSERT INTO pta_publication(id,revision,published_at) VALUES(1,'','');

CREATE TABLE pta_projection (
  section TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  digest TEXT NOT NULL,
  PRIMARY KEY(section,key)
);
