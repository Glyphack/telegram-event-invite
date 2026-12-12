-- The time zone an event's times are in, as an IANA name like Europe/London, set only when
-- the organizer's text named one. NULL means no zone: the times are shown and saved as written,
-- which is how every event before this column worked.
ALTER TABLE events ADD COLUMN time_zone TEXT;
