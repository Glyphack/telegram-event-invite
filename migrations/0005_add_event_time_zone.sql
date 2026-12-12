-- The time zone an event's times are in, as an IANA name like Europe/Amsterdam.
-- The slot times stay wall-clock times in this zone. NULL means the bot's default zone,
-- which is what events made before this column were in.
ALTER TABLE events ADD COLUMN time_zone TEXT;
