-- An event can offer several possible times. Each time slot belongs to one event,
-- and people vote for the slots they can make.
CREATE TABLE events (
  id TEXT PRIMARY KEY,
  organizer_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  inline_message_id TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Times are floating local wall-clock times, YYYYMMDDTHHmmSS, like the rest of the bot.
-- suggested_by is NULL for the times read from the organizer's text.
CREATE TABLE time_slots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL REFERENCES events (id) ON DELETE CASCADE,
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  suggested_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (event_id, starts_at)
);

CREATE TABLE slot_votes (
  slot_id INTEGER NOT NULL REFERENCES time_slots (id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (slot_id, user_id)
);
