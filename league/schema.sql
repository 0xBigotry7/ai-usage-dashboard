CREATE TABLE IF NOT EXISTS standings (
  owner TEXT NOT NULL,
  period TEXT NOT NULL,
  thousands INTEGER NOT NULL CHECK(thousands BETWEEN 1 AND 10000000000),
  tier TEXT NOT NULL,
  PRIMARY KEY (owner,period)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS overall ON standings(period,thousands DESC);
CREATE INDEX IF NOT EXISTS peers ON standings(period,tier,thousands DESC);
