PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS rooms (
  room_id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS items (
  item_id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  meta_iv TEXT NOT NULL,
  meta_cipher TEXT NOT NULL,
  data_iv TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_items_room_created ON items(room_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_items_expiry ON items(expires_at);
CREATE INDEX IF NOT EXISTS idx_rooms_expiry ON rooms(expires_at);
