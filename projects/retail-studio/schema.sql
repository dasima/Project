PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, category TEXT NOT NULL, subtitle TEXT NOT NULL,
  price INTEGER NOT NULL, listPrice INTEGER NOT NULL, memberPrice INTEGER NOT NULL,
  floor INTEGER NOT NULL, stock INTEGER NOT NULL CHECK (stock >= 0),
  image TEXT NOT NULL, badge TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS members (
  id INTEGER PRIMARY KEY, account TEXT NOT NULL UNIQUE, name TEXT NOT NULL, password TEXT NOT NULL,
  code TEXT NOT NULL UNIQUE, referrer INTEGER REFERENCES members(id), points INTEGER NOT NULL DEFAULT 0,
  purchased INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY, member INTEGER REFERENCES members(id), operator INTEGER NOT NULL DEFAULT 0,
  expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS campaigns (
  id INTEGER PRIMARY KEY, start INTEGER NOT NULL, end INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS deals (
  campaign INTEGER NOT NULL REFERENCES campaigns(id), product TEXT NOT NULL REFERENCES products(id),
  price INTEGER NOT NULL, remaining INTEGER NOT NULL CHECK (remaining >= 0), capacity INTEGER NOT NULL,
  PRIMARY KEY (campaign, product)
);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, member INTEGER NOT NULL REFERENCES members(id), request TEXT NOT NULL,
  fingerprint TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL,
  subtotal INTEGER NOT NULL, shipping INTEGER NOT NULL, pointsUsed INTEGER NOT NULL,
  pointsEarned INTEGER NOT NULL, total INTEGER NOT NULL, referrer INTEGER REFERENCES members(id),
  commission INTEGER NOT NULL, showroom TEXT, channel TEXT NOT NULL, delivery TEXT NOT NULL,
  contact TEXT NOT NULL, phone TEXT NOT NULL, address TEXT NOT NULL, tracking TEXT,
  UNIQUE (member, request)
);
CREATE TABLE IF NOT EXISTS order_items (
  orderId TEXT NOT NULL REFERENCES orders(id), product TEXT NOT NULL REFERENCES products(id),
  title TEXT NOT NULL, image TEXT NOT NULL, quantity INTEGER NOT NULL, price INTEGER NOT NULL,
  campaign INTEGER REFERENCES campaigns(id), PRIMARY KEY (orderId, product)
);
CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY, member INTEGER NOT NULL REFERENCES members(id), orderId TEXT REFERENCES orders(id),
  type TEXT NOT NULL, amount INTEGER NOT NULL, created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS showroom_visits (
  visitor TEXT NOT NULL, showroom TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY (visitor, showroom)
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS media_assets (name TEXT PRIMARY KEY, data BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS payouts (
  id TEXT PRIMARY KEY, member INTEGER NOT NULL REFERENCES members(id), amount INTEGER NOT NULL CHECK (amount > 0),
  status TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER, reference TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS orders_status_created ON orders(status, created);
CREATE INDEX IF NOT EXISTS orders_member_created ON orders(member, created);
CREATE INDEX IF NOT EXISTS ledger_member ON ledger(member, id);
CREATE INDEX IF NOT EXISTS payouts_member ON payouts(member, created);
