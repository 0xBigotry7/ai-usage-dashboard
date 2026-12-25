-- Additive schema. The legacy anonymous distribution never feeds these boards.
CREATE TABLE IF NOT EXISTS league_rooms (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, owner TEXT NOT NULL,
  listed INTEGER NOT NULL DEFAULT 0, invite TEXT UNIQUE, remaining INTEGER NOT NULL DEFAULT 0,
  expires INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS league_members (
  room TEXT NOT NULL REFERENCES league_rooms(id) ON DELETE CASCADE,
  member TEXT NOT NULL, alias TEXT NOT NULL COLLATE NOCASE, joined INTEGER NOT NULL,
  PRIMARY KEY(room,member), UNIQUE(room,alias)
);
CREATE TABLE IF NOT EXISTS league_results (
  room TEXT NOT NULL, member TEXT NOT NULL, period TEXT NOT NULL,
  thousands INTEGER NOT NULL CHECK(thousands BETWEEN 1 AND 10000000000),
  dimensions TEXT NOT NULL, updated INTEGER NOT NULL,
  PRIMARY KEY(room,member,period),
  FOREIGN KEY(room,member) REFERENCES league_members(room,member) ON DELETE CASCADE
);
-- Words that no nickname and no circle name may hold. The operator fills this in.
CREATE TABLE IF NOT EXISTS league_words (
  word TEXT PRIMARY KEY, whole INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS league_by_period ON league_results(period,room,thousands DESC);
CREATE INDEX IF NOT EXISTS league_by_age ON league_results(updated);
CREATE TRIGGER IF NOT EXISTS league_claim AFTER INSERT ON league_members
WHEN NEW.member != (SELECT owner FROM league_rooms WHERE id=NEW.room)
BEGIN
  UPDATE league_rooms SET remaining=remaining-1 WHERE id=NEW.room AND remaining>0;
END;
INSERT OR IGNORE INTO league_rooms(id,title,owner,created) VALUES ('open','Open League','',0);
