PRAGMA busy_timeout=3000;
PRAGMA foreign_keys=ON;
PRAGMA journal_mode=WAL;
PRAGMA synchronous=FULL;
CREATE TABLE IF NOT EXISTS sessions(
  id TEXT PRIMARY KEY, config TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS agreements(version TEXT PRIMARY KEY, body TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS users(
  id TEXT PRIMARY KEY, nickname TEXT NOT NULL, realName TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '',
  payout TEXT NOT NULL DEFAULT '', vip INTEGER NOT NULL DEFAULT 0, closed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS signatures(
  id INTEGER PRIMARY KEY, userId TEXT REFERENCES users, version TEXT REFERENCES agreements,
  realName TEXT NOT NULL, signature TEXT NOT NULL, at INTEGER NOT NULL,
  UNIQUE(userId, version, realName)
);
CREATE TABLE IF NOT EXISTS consents(
  id INTEGER PRIMARY KEY, userId TEXT REFERENCES users, sessionId TEXT REFERENCES sessions,
  notice TEXT NOT NULL, disclaimer TEXT NOT NULL, at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens(
  hash TEXT PRIMARY KEY, userId TEXT NOT NULL, expires INTEGER NOT NULL, demo INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS plates(
  sessionId TEXT REFERENCES sessions, userId TEXT REFERENCES users, plate TEXT NOT NULL,
  PRIMARY KEY(sessionId, userId), UNIQUE(sessionId, plate)
);
CREATE TABLE IF NOT EXISTS lots(
  id TEXT PRIMARY KEY, sessionId TEXT REFERENCES sessions, seq INTEGER NOT NULL,
  details TEXT NOT NULL, price INTEGER NOT NULL, views INTEGER NOT NULL DEFAULT 0,
  leader TEXT REFERENCES users, ceiling INTEGER NOT NULL DEFAULT 0, proxyAt INTEGER,
  endAt INTEGER NOT NULL, extended INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'live', warned INTEGER NOT NULL DEFAULT 0,
  UNIQUE(sessionId, seq), CHECK(leader IS NULL OR ceiling >= price)
);
CREATE TABLE IF NOT EXISTS bids(
  id INTEGER PRIMARY KEY AUTOINCREMENT, lotId TEXT REFERENCES lots,
  userId TEXT REFERENCES users, plate TEXT NOT NULL, price INTEGER NOT NULL, at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bids_lot ON bids(lotId,id);
CREATE TABLE IF NOT EXISTS requests(
  id INTEGER PRIMARY KEY, userId TEXT REFERENCES users, requestId TEXT NOT NULL,
  lotId TEXT REFERENCES lots, kind TEXT NOT NULL, amount INTEGER NOT NULL, at INTEGER NOT NULL,
  UNIQUE(userId, requestId)
);
CREATE TABLE IF NOT EXISTS visits(
  userId TEXT REFERENCES users, lotId TEXT REFERENCES lots, at INTEGER NOT NULL,
  PRIMARY KEY(userId,lotId)
);
CREATE TABLE IF NOT EXISTS follows(
  userId TEXT REFERENCES users, lotId TEXT REFERENCES lots, at INTEGER NOT NULL,
  PRIMARY KEY(userId,lotId)
);
CREATE TABLE IF NOT EXISTS deposits(
  id TEXT PRIMARY KEY, userId TEXT REFERENCES users, sessionId TEXT REFERENCES sessions, amount INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('frozen','refunding','refunded','forfeited')),
  at INTEGER NOT NULL, UNIQUE(userId,sessionId)
);
CREATE TABLE IF NOT EXISTS orders(
  id TEXT PRIMARY KEY, userId TEXT REFERENCES users, sessionId TEXT REFERENCES sessions,
  lotId TEXT UNIQUE NOT NULL, title TEXT NOT NULL, amount NUMERIC NOT NULL, at INTEGER NOT NULL,
  dueAt INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','paid','closed','offline'))
);
CREATE INDEX IF NOT EXISTS orders_due ON orders(status,dueAt);
CREATE TABLE IF NOT EXISTS ledger(
  id INTEGER PRIMARY KEY, depositId TEXT REFERENCES deposits, userId TEXT REFERENCES users,
  sessionId TEXT REFERENCES sessions, amount INTEGER NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('deposit','auto','manual','forfeit')),
  reason TEXT NOT NULL, at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS deposit_in ON ledger(depositId) WHERE type='deposit';
CREATE UNIQUE INDEX IF NOT EXISTS deposit_out ON ledger(depositId) WHERE type!='deposit';
CREATE TABLE IF NOT EXISTS audit(
  id INTEGER PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, userId TEXT, reason TEXT NOT NULL, at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS notifications(
  id INTEGER PRIMARY KEY, userId TEXT NOT NULL, event TEXT NOT NULL, message TEXT NOT NULL,
  at INTEGER NOT NULL, UNIQUE(userId,event)
);
CREATE TABLE IF NOT EXISTS consignments(
  id TEXT PRIMARY KEY, userId TEXT REFERENCES users, title TEXT NOT NULL, description TEXT NOT NULL,
  phone TEXT NOT NULL, status TEXT NOT NULL, at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS consignment_settlements(
  consignmentId TEXT PRIMARY KEY REFERENCES consignments(id),
  hammerFen INTEGER NOT NULL CHECK(hammerFen>0),
  commissionFen INTEGER NOT NULL CHECK(commissionFen>=0),
  expensesFen INTEGER NOT NULL CHECK(expensesFen>=0),
  netFen INTEGER NOT NULL CHECK(netFen=hammerFen-commissionFen-expensesFen AND netFen>=0),
  reference TEXT NOT NULL UNIQUE, note TEXT NOT NULL, at INTEGER NOT NULL
) STRICT;
CREATE TRIGGER IF NOT EXISTS settlement_insert_status BEFORE INSERT ON consignment_settlements
WHEN NOT EXISTS (SELECT 1 FROM consignments WHERE id=NEW.consignmentId AND status='已结算')
BEGIN SELECT RAISE(ABORT,'consignment is unsettled'); END;
CREATE TRIGGER IF NOT EXISTS consignment_status_locked BEFORE UPDATE OF status ON consignments
WHEN NEW.status!='已结算' AND EXISTS (SELECT 1 FROM consignment_settlements WHERE consignmentId=OLD.id)
BEGIN SELECT RAISE(ABORT,'consignment settlement is locked'); END;
CREATE TRIGGER IF NOT EXISTS settlements_no_update BEFORE UPDATE ON consignment_settlements
BEGIN SELECT RAISE(ABORT,'consignment settlement is locked'); END;
CREATE TRIGGER IF NOT EXISTS settlements_no_delete BEFORE DELETE ON consignment_settlements
BEGIN SELECT RAISE(ABORT,'consignment settlement is locked'); END;
CREATE TRIGGER IF NOT EXISTS bids_no_update BEFORE UPDATE ON bids BEGIN SELECT RAISE(ABORT,'bids are append-only'); END;
CREATE TRIGGER IF NOT EXISTS bids_no_delete BEFORE DELETE ON bids BEGIN SELECT RAISE(ABORT,'bids are append-only'); END;
CREATE TRIGGER IF NOT EXISTS ledger_no_update BEFORE UPDATE ON ledger BEGIN SELECT RAISE(ABORT,'ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ledger_no_delete BEFORE DELETE ON ledger BEGIN SELECT RAISE(ABORT,'ledger is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT,'audit is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT,'audit is append-only'); END;
