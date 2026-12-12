import {
  TelegramClient,
  type TelegramMessage,
  type TelegramInlineQuery,
  type TelegramCallbackQuery,
  type TelegramChosenInlineResult,
  type TelegramUpdate,
  type TelegramUser,
  type InlineQueryResultArticle,
  type InlineKeyboardButton,
  type MessageEntity,
} from "./telegram";

const DEBUG = true;
const BOT_USERNAME = "tinyinvitebot";
const MAX_SLOTS = 8;
// Only used to work out what day it is, for "tomorrow" and the time picker. Times without a
// zone in the text stay as written and are never converted.
const HOME_TIME_ZONE = "Europe/Amsterdam";
// The zones the organizer can pick when editing an event. Buttons can't take typed text, so it's a short list.
const EDIT_TIME_ZONES = [
  "Europe/London",
  "Europe/Amsterdam",
  "America/New_York",
  "America/Los_Angeles",
  "Asia/Dubai",
  "Asia/Kolkata",
  "Asia/Tokyo",
  "Australia/Sydney",
];

export interface Env {
  DB: D1Database;
  BOT_TOKEN: string;
  AI: Ai;
}

// --- Interfaces ---

export interface User {
  userId: number;
  email: string | null;
  updatedAt: string;
}

// Wall-clock times as written, YYYYMMDDTHHmmSS. In the event's zone when it has one.
export interface SlotTime {
  start: string;
  end: string;
}

export interface Voter {
  userId: number;
  email: string | null;
}

export interface TimeSlot extends SlotTime {
  id: number;
  suggestedBy: number | null; // null for the times read from the organizer's text
  voters: Voter[];
}

export interface EventRecord {
  id: string;
  organizerId: number;
  title: string;
  inlineMessageId: string | null;
  timeZone: string | null; // IANA name, only when the text named a zone; null: times as written
  slots: TimeSlot[]; // sorted by start
}

// --- Datetime helpers ---
// Compact wall-clock format: YYYYMMDDTHHmmSS, optionally trailing Z. Everything is
// computed in UTC so the wall-clock digits round-trip untouched. A "day" is YYYYMMDD.

const DAY_MS = 24 * 60 * 60_000;
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function stripZ(dt: string): string {
  return dt.endsWith("Z") ? dt.slice(0, -1) : dt;
}

function compactToMs(dt: string): number {
  const m = stripZ(dt).match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/);
  if (!m) throw new Error(`Invalid datetime: ${dt}`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}

function msToCompact(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}`;
}

function dayToMs(day: string): number {
  return compactToMs(`${day.slice(0, 8)}T000000`);
}

function msToDay(ms: number): string {
  return msToCompact(ms).slice(0, 8);
}

// Today in the given zone.
function todayDay(now = Date.now(), timeZone = "UTC"): string {
  return msToDay(now + zoneOffsetMs(timeZone, now));
}

function isoToCompact(iso: string): string {
  const m = iso.trim().match(/(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) throw new Error(`Invalid datetime from model: ${iso}`);
  return `${m[1]}${m[2]}${m[3]}T${m[4]}${m[5]}${m[6] ?? "00"}`;
}

function clock(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

// "Saturday the 14th of December 2026"
function formatDay(dayOrDatetime: string): string {
  const d = new Date(dayToMs(dayOrDatetime));
  const day = d.getUTCDate();
  const suffix = day === 1 || day === 21 || day === 31 ? "st" : day === 2 || day === 22 ? "nd" : day === 3 || day === 23 ? "rd" : "th";
  return `${DAYS[d.getUTCDay()]} the ${day}${suffix} of ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

function formatDatetime(dt: string): string {
  return `${formatDay(dt)} ${clock(compactToMs(dt))}`;
}

// "Sat 14 Dec"
function shortDay(ms: number): string {
  const d = new Date(ms);
  return `${DAYS[d.getUTCDay()].slice(0, 3)} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()].slice(0, 3)}`;
}

// "Sat 14 Dec 19:00", short enough for a button.
function shortDatetime(dt: string): string {
  const ms = compactToMs(dt);
  return `${shortDay(ms)} ${clock(ms)}`;
}

function slotDurationMs(slot: SlotTime | undefined): number {
  if (!slot) return 60 * 60_000;
  const ms = compactToMs(slot.end) - compactToMs(slot.start);
  return ms > 0 ? ms : 60 * 60_000;
}

// --- Time zones ---
// Slots keep the wall-clock time people wrote. When the text names a zone, these turn that into
// a real moment, for the message (Telegram shows it in each reader's zone) and for calendar links.
// Without a zone nothing is converted: 8 o'clock is 8 o'clock wherever you are.

function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

// The IANA name for what the model wrote, or null when it is not one.
function resolveTimeZone(name: string | null | undefined): string | null {
  if (!name || !isValidTimeZone(name)) return null;
  return new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone;
}

// How far the zone's clock is ahead of UTC at that moment.
function zoneOffsetMs(timeZone: string, utcMs: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(utcMs));
  const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value);
  const wall = Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"));
  return wall - Math.floor(utcMs / 1000) * 1000; // the parts have no milliseconds
}

// The moment a wall-clock time in a zone happens. A time skipped by a clock change moves an hour later.
function wallToUtcMs(dt: string, timeZone: string): number {
  const wall = compactToMs(dt);
  const guess = wall - zoneOffsetMs(timeZone, wall);
  return wall - zoneOffsetMs(timeZone, guess);
}

// "CET", "BST" or "EST" when there is a common short name, else an offset like "GMT+9".
function zoneAbbreviation(timeZone: string, utcMs: number): string {
  const name = (locale: string) =>
    new Intl.DateTimeFormat(locale, { timeZone, timeZoneName: "short" }).formatToParts(new Date(utcMs)).find((p) => p.type === "timeZoneName")?.value ?? "";
  const british = name("en-GB");
  if (/^[A-Z]{2,5}$/.test(british)) return british;
  const american = name("en-US");
  if (/^[A-Z]{2,5}$/.test(american)) return american;
  return british || timeZone;
}

// The zone's short name at a wall-clock time in it ("CET" in winter, "CEST" in summer).
function zoneAt(timeZone: string, dt: string): string {
  return zoneAbbreviation(timeZone, wallToUtcMs(dt, timeZone));
}

// "Sat 14 Dec 19:00", plus the zone when there is one ("Sat 14 Dec 19:00 CET"), for buttons and
// short notes, which can't show each reader's own time.
function shortWhen(dt: string, timeZone: string | null): string {
  return timeZone ? `${shortDatetime(dt)} ${zoneAt(timeZone, dt)}` : shortDatetime(dt);
}

// " (CET)" for the time picker when the event has a zone, else nothing.
function pickerZone(day: string, timeZone: string | null): string {
  return timeZone ? ` (${zoneAt(timeZone, `${day.slice(0, 8)}T120000`)})` : "";
}

// "New York" for America/New_York.
function zoneCity(timeZone: string): string {
  return (timeZone.split("/").pop() ?? timeZone).replace(/_/g, " ");
}

// "London (GMT)", named as at the event's first time.
function zoneLabel(event: EventRecord, timeZone: string): string {
  return `${zoneCity(timeZone)} (${zoneAt(timeZone, event.slots[0].start)})`;
}

// --- Event IDs ---
// Short and alphanumeric so they fit in callback data and in /start deep links.

const ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function newEventId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return Array.from(bytes, (b) => ID_ALPHABET[b % ID_ALPHABET.length]).join("");
}

// --- Store ---

interface EventRow {
  id: string;
  organizer_id: number;
  title: string;
  inline_message_id: string | null;
  time_zone: string | null;
}

interface SlotRow {
  id: number;
  starts_at: string;
  ends_at: string;
  suggested_by: number | null;
}

interface VoteRow {
  slot_id: number;
  user_id: number;
  email: string | null;
}

class Store {
  constructor(private db: D1Database) {}

  async getUser(userId: number): Promise<User | null> {
    const row = await this.db
      .prepare("SELECT user_id, email, updated_at FROM users WHERE user_id = ?")
      .bind(userId)
      .first<{ user_id: number; email: string | null; updated_at: string }>();
    if (!row) return null;
    return { userId: row.user_id, email: row.email, updatedAt: row.updated_at };
  }

  async setEmail(userId: number, email: string): Promise<User> {
    await this.db
      .prepare(
        `INSERT INTO users (user_id, email, updated_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT (user_id) DO UPDATE SET
           email = excluded.email,
           updated_at = datetime('now')`
      )
      .bind(userId, email)
      .run();
    return (await this.getUser(userId))!;
  }

  // The organizer is counted in for every time they wrote.
  async createEvent(organizerId: number, title: string, times: SlotTime[], timeZone: string | null = null): Promise<EventRecord> {
    const id = newEventId();
    await this.db.batch([
      this.db
        .prepare("INSERT INTO events (id, organizer_id, title, time_zone) VALUES (?, ?, ?, ?)")
        .bind(id, organizerId, title, timeZone),
      ...times.map((t) =>
        this.db
          .prepare("INSERT OR IGNORE INTO time_slots (event_id, starts_at, ends_at) VALUES (?, ?, ?)")
          .bind(id, stripZ(t.start), stripZ(t.end))
      ),
      this.db
        .prepare("INSERT OR IGNORE INTO slot_votes (slot_id, user_id) SELECT id, ? FROM time_slots WHERE event_id = ? ORDER BY starts_at")
        .bind(organizerId, id),
    ]);
    return (await this.getEvent(id))!;
  }

  async getEvent(id: string): Promise<EventRecord | null> {
    const [events, slots, votes] = await this.db.batch<unknown>([
      this.db.prepare("SELECT id, organizer_id, title, inline_message_id, time_zone FROM events WHERE id = ?").bind(id),
      this.db
        .prepare("SELECT id, starts_at, ends_at, suggested_by FROM time_slots WHERE event_id = ? ORDER BY starts_at, id")
        .bind(id),
      this.db
        .prepare(
          `SELECT v.slot_id, v.user_id, u.email FROM slot_votes v
           JOIN time_slots s ON s.id = v.slot_id
           LEFT JOIN users u ON u.user_id = v.user_id
           WHERE s.event_id = ?
           ORDER BY v.rowid`
        )
        .bind(id),
    ]);
    const event = (events.results as EventRow[])[0];
    if (!event) return null;
    const voteRows = votes.results as VoteRow[];
    return {
      id: event.id,
      organizerId: event.organizer_id,
      title: event.title,
      inlineMessageId: event.inline_message_id,
      timeZone: resolveTimeZone(event.time_zone),
      slots: (slots.results as SlotRow[]).map((s) => ({
        id: s.id,
        start: s.starts_at,
        end: s.ends_at,
        suggestedBy: s.suggested_by,
        voters: voteRows.filter((v) => v.slot_id === s.id).map((v) => ({ userId: v.user_id, email: v.email })),
      })),
    };
  }

  async getEventIdByInlineMessage(inlineMessageId: string): Promise<string | null> {
    const row = await this.db
      .prepare("SELECT id FROM events WHERE inline_message_id = ?")
      .bind(inlineMessageId)
      .first<{ id: string }>();
    return row?.id ?? null;
  }

  // Remembers which message the event became, so sent events are never cleaned up as drafts.
  async linkInlineMessage(eventId: string, inlineMessageId: string): Promise<void> {
    await this.db
      .prepare("UPDATE OR IGNORE events SET inline_message_id = ? WHERE id = ? AND inline_message_id IS NULL")
      .bind(inlineMessageId, eventId)
      .run();
  }

  // Returns the slot id, and whether it is new (false when that start time was already there).
  async addSlot(eventId: string, time: SlotTime, suggestedBy: number): Promise<{ slotId: number; added: boolean }> {
    const insert = await this.db
      .prepare("INSERT OR IGNORE INTO time_slots (event_id, starts_at, ends_at, suggested_by) VALUES (?, ?, ?, ?)")
      .bind(eventId, stripZ(time.start), stripZ(time.end), suggestedBy)
      .run();
    const row = await this.db
      .prepare("SELECT id FROM time_slots WHERE event_id = ? AND starts_at = ?")
      .bind(eventId, stripZ(time.start))
      .first<{ id: number }>();
    return { slotId: row!.id, added: insert.meta.changes > 0 };
  }

  async addVote(slotId: number, userId: number): Promise<void> {
    await this.db.prepare("INSERT OR IGNORE INTO slot_votes (slot_id, user_id) VALUES (?, ?)").bind(slotId, userId).run();
  }

  async removeVote(slotId: number, userId: number): Promise<void> {
    await this.db.prepare("DELETE FROM slot_votes WHERE slot_id = ? AND user_id = ?").bind(slotId, userId).run();
  }

  async removeAllVotes(eventId: string, userId: number): Promise<void> {
    await this.db
      .prepare("DELETE FROM slot_votes WHERE user_id = ? AND slot_id IN (SELECT id FROM time_slots WHERE event_id = ?)")
      .bind(userId, eventId)
      .run();
  }

  async removeSlot(eventId: string, slotId: number): Promise<void> {
    await this.db.batch([
      this.db.prepare("DELETE FROM slot_votes WHERE slot_id = ?").bind(slotId),
      this.db.prepare("DELETE FROM time_slots WHERE id = ? AND event_id = ?").bind(slotId, eventId),
    ]);
  }

  // The slots keep their clock times, which now mean that time in the new zone.
  async setTimeZone(eventId: string, timeZone: string | null): Promise<void> {
    await this.db.prepare("UPDATE events SET time_zone = ? WHERE id = ?").bind(timeZone, eventId).run();
  }

  // Every inline query stores a draft event; the ones nobody sent or touched go after 30 days.
  async deleteStaleDrafts(): Promise<void> {
    await this.db
      .prepare("DELETE FROM events WHERE inline_message_id IS NULL AND created_at < datetime('now', '-30 days')")
      .run();
  }

  // Messages sent before time slots existed carry the whole event in their buttons and keep
  // their RSVPs in the rsvps table. The first tap turns such a message into a stored event.
  async upgradeLegacyEvent(inlineMessageId: string, organizerId: number, title: string, time: SlotTime): Promise<string> {
    const existing = await this.getEventIdByInlineMessage(inlineMessageId);
    if (existing) return existing;
    const id = newEventId();
    try {
      await this.db.batch([
        this.db
          .prepare("INSERT INTO events (id, organizer_id, title, inline_message_id) VALUES (?, ?, ?, ?)")
          .bind(id, organizerId, title, inlineMessageId),
        this.db
          .prepare("INSERT INTO time_slots (event_id, starts_at, ends_at) VALUES (?, ?, ?)")
          .bind(id, stripZ(time.start), stripZ(time.end)),
        this.db
          .prepare(
            `INSERT OR IGNORE INTO slot_votes (slot_id, user_id, created_at)
             SELECT s.id, r.user_id, r.created_at FROM rsvps r, time_slots s
             WHERE s.event_id = ? AND r.inline_message_id = ?
             ORDER BY r.created_at`
          )
          .bind(id, inlineMessageId),
      ]);
      return id;
    } catch (err) {
      // Two taps at once: the other one created the event first.
      const created = await this.getEventIdByInlineMessage(inlineMessageId);
      if (created) return created;
      throw err;
    }
  }
}

// --- AI parsing ---

const EVENT_MODEL = "@cf/google/gemma-4-26b-a4b-it";

type RunChatModel = (model: string, inputs: ChatCompletionsMessagesInput) => Promise<ChatCompletionsOutput>;

// A time as the model wrote it: ISO local datetimes, or minutes from now for "in 1 hour".
type ParsedTime = { start: string; end: string } | { inMinutes: number };

interface ParsedEvent {
  title: string;
  times: ParsedTime[];
  timeZone: string | null; // as the model wrote it, checked later
}

function buildSystemPrompt(reference: Date): string {
  const today = new Intl.DateTimeFormat("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric", timeZone: HOME_TIME_ZONE }).format(reference);
  return `You turn the user's text into a calendar event. Today is ${today}.

The user may give one time, or several alternative times for people to choose from.
Work out the actual calendar date of each time the user means, then return it as a concrete date and time.

Return ONLY a JSON object with these fields and nothing else:
- "title": a short event title taken from the text.
- "times": a list with one entry per time the user offers. Each entry has:
  - "start": the start as a local datetime in the format YYYY-MM-DDTHH:MM:SS (24-hour, no timezone).
  - "end": the end in the same format.
  For a time counted from now in hours or minutes, such as "in 1 hour", "in 30 minutes" or
  "in 2 hours", the entry instead has only "in_minutes": how many minutes from now (60 for
  "in 1 hour"). Do not work out the clock time for these.
- "time_zone": the IANA time zone name, only when the text itself says which zone or place the
  times are in, such as "London time", "CET", "8pm EST" or "Tokyo time" (for example
  "Europe/London", "Europe/Amsterdam", "America/New_York", "Asia/Tokyo"). Otherwise null.
  Never guess a zone the text does not name.

Rules:
- Resolve relative dates like "tomorrow", "next monday", or "in 3 days" into the real date using today's date above.
  Only hours and minutes from now use "in_minutes": "in 3 days" is still a date.
- "in 1 hour Amsterdam time" is "in_minutes": 60 with "time_zone": "Europe/Amsterdam".
- Use the exact clock time the user said. Never convert time zones.
- When the user offers alternatives, such as "at 7 or 8pm" or "saturday or sunday at 6", add one entry per alternative.
- A range such as "from 7 to 9" is one entry with that start and end, not two entries.
- If the user gives no time, use 12:00:00.
- If the user gives no end time, make "end" one hour after "start".

No prose, no explanation, only the JSON object.`;
}

function parseModelEvent(raw: unknown): ParsedEvent {
  const text = typeof raw === "string" ? raw : JSON.stringify(raw);
  const json = text.replace(/<think>[\s\S]*?<\/think>/g, "").match(/\{[\s\S]*\}/)?.[0];
  if (!json) throw new Error("model returned no JSON");
  const obj = JSON.parse(json) as Record<string, unknown>;
  // Also accept a single top-level start/end, the shape used before multiple times.
  const entries: unknown[] = Array.isArray(obj.times) ? obj.times : [obj];
  const times = entries.flatMap((entry): ParsedTime[] => {
    if (typeof entry !== "object" || entry === null) return [];
    const t = entry as Record<string, unknown>;
    if (typeof t.in_minutes === "number") return [{ inMinutes: t.in_minutes }];
    if (typeof t.start === "string") return [{ start: t.start, end: typeof t.end === "string" ? t.end : "" }];
    return [];
  });
  if (times.length === 0) throw new Error("model returned no start time");
  const timeZone = typeof obj.time_zone === "string" && obj.time_zone.trim() ? obj.time_zone.trim() : null;
  return { title: typeof obj.title === "string" ? obj.title : "", times, timeZone };
}

async function extractEvent(ai: Ai, query: string, reference: Date): Promise<ParsedEvent> {
  const input: ChatCompletionsMessagesInput = {
    messages: [
      { role: "system", content: buildSystemPrompt(reference) },
      { role: "user", content: query },
    ],
    temperature: 0,
    chat_template_kwargs: { enable_thinking: false },
  };

  const run = async (): Promise<ParsedEvent> => {
    const response = await (ai.run as unknown as RunChatModel)(EVENT_MODEL, input);
    return parseModelEvent(response.choices[0]?.message.content);
  };

  try {
    return await run();
  } catch {
    return run();
  }
}

// Turns the model's times into sorted, de-duplicated slots. A time counted from now ("in 1 hour")
// starts from the clock in clockZone at now, to the minute.
function toSlotTimes(times: ParsedTime[], clockZone = HOME_TIME_ZONE, now = Date.now()): SlotTime[] {
  const clockNow = Math.floor((now + zoneOffsetMs(clockZone, now)) / 60_000) * 60_000;
  const byStart = new Map<string, SlotTime>();
  for (const t of times) {
    let start: string;
    let end = "";
    if ("inMinutes" in t) {
      start = msToCompact(clockNow + t.inMinutes * 60_000);
    } else {
      try {
        start = isoToCompact(t.start);
      } catch {
        continue;
      }
      try {
        end = isoToCompact(t.end);
      } catch {
        end = "";
      }
    }
    if (!end || compactToMs(end) <= compactToMs(start)) end = msToCompact(compactToMs(start) + 60 * 60_000);
    if (!byStart.has(start)) byStart.set(start, { start, end });
  }
  const slots = [...byStart.values()].sort((a, b) => a.start.localeCompare(b.start)).slice(0, MAX_SLOTS);
  if (slots.length === 0) throw new Error("model returned no valid time");
  return slots;
}

async function parseEventWithAI(ai: Ai, query: string): Promise<{ title: string; times: SlotTime[]; timeZone: string | null }> {
  const parsed = await extractEvent(ai, query, new Date());
  const timeZone = resolveTimeZone(parsed.timeZone);
  return { title: parsed.title.trim() || "Event", times: toSlotTimes(parsed.times, timeZone ?? HOME_TIME_ZONE), timeZone };
}

// --- Callback data ---
// Telegram caps callback_data at 64 bytes, so buttons carry the event id and the store
// holds the rest.
//   y:<event>:<slot>   I'm in (single-time events)
//   t:<event>:<slot>   toggle a time (events with several times)
//   n:<event>          I'm out of every time
//   s:<event>          suggest a time: the buttons turn into a day picker
//   pw:<event>:<day>   picker: show 7 days from <day>
//   pd:<event>:<day>   picker: day chosen, show hours
//   ph:<event>:<day>:<HH>      picker: hour chosen, show minutes
//   pm:<event>:<day>:<HHmm>    picker: time chosen, add it
//   c:<event>          save to calendar: the buttons turn into one calendar link per time
//   x:<event>          back to the usual buttons
//   e:<event>          edit (organizer only): the buttons turn into the edit view
//   er:<event>:<slot>  edit: remove a time
//   ez:<event>         edit: show the time zones
//   zs:<event>:<zone>  edit: set the time zone (an IANA name, or - for none)
// Older messages use y|n:<title>:<start epoch>:<end epoch>:<organizer>.

export type Callback =
  | { action: "legacy"; vote: "y" | "n"; title: string; time: SlotTime; organizerId: number }
  | { action: "y" | "t" | "er"; eventId: string; slotId: number }
  | { action: "n" | "s" | "c" | "x" | "e" | "ez"; eventId: string }
  | { action: "zs"; eventId: string; timeZone: string | null }
  | { action: "pw" | "pd"; eventId: string; day: string }
  | { action: "ph"; eventId: string; day: string; hour: number }
  | { action: "pm"; eventId: string; day: string; hour: number; minute: number };

const EVENT_ID_RE = /^[A-Za-z0-9]{1,32}$/;
const DAY_RE = /^\d{8}$/;

function parseCallback(data: string): Callback | null {
  const parts = data.split(":");
  const [action, eventId] = parts;

  if ((action === "y" || action === "n") && parts.length >= 5) {
    const [start, end, organizer] = parts.slice(-3).map(Number);
    if (![start, end, organizer].every(Number.isFinite)) return null;
    return {
      action: "legacy",
      vote: action,
      title: parts.slice(1, -3).join(":"),
      time: { start: msToCompact(start * 1000), end: msToCompact(end * 1000) },
      organizerId: organizer,
    };
  }

  if (!eventId || !EVENT_ID_RE.test(eventId)) return null;

  switch (action) {
    case "y":
    case "t":
    case "er": {
      const slotId = Number(parts[2]);
      return parts.length === 3 && Number.isInteger(slotId) ? { action, eventId, slotId } : null;
    }
    case "n":
    case "s":
    case "c":
    case "x":
    case "e":
    case "ez":
      return parts.length === 2 ? { action, eventId } : null;
    case "zs": {
      // "-" is no zone; anything else must be a real one.
      const timeZone = parts[2] === "-" ? null : resolveTimeZone(parts[2]);
      return parts.length === 3 && (timeZone || parts[2] === "-") ? { action, eventId, timeZone } : null;
    }
    case "pw":
    case "pd":
      return parts.length === 3 && DAY_RE.test(parts[2]) ? { action, eventId, day: parts[2] } : null;
    case "ph": {
      const hour = Number(parts[3]);
      if (parts.length !== 4 || !DAY_RE.test(parts[2]) || !/^\d{2}$/.test(parts[3]) || hour > 23) return null;
      return { action, eventId, day: parts[2], hour };
    }
    case "pm": {
      if (parts.length !== 4 || !DAY_RE.test(parts[2]) || !/^\d{4}$/.test(parts[3])) return null;
      const hour = Number(parts[3].slice(0, 2));
      const minute = Number(parts[3].slice(2));
      if (hour > 23 || minute > 59) return null;
      return { action, eventId, day: parts[2], hour, minute };
    }
  }
  return null;
}

// --- Rendering ---

function isFull(event: EventRecord): boolean {
  return event.slots.length >= MAX_SLOTS;
}

// Lays buttons out a few per row.
function inRows(buttons: InlineKeyboardButton[], perRow: number): Keyboard {
  const rows: Keyboard = [];
  for (let i = 0; i < buttons.length; i += perRow) rows.push(buttons.slice(i, i + perRow));
  return rows;
}

type Names = Map<number, string>;
type Keyboard = InlineKeyboardButton[][];

function nameOf(names: Names, userId: number): string {
  return names.get(userId) ?? "Unknown";
}

// Everyone who is in for at least one time, organizer first.
function attendeeIds(event: EventRecord): number[] {
  const ids = [...new Set(event.slots.flatMap((s) => s.voters.map((v) => v.userId)))];
  return [...ids.filter((id) => id === event.organizerId), ...ids.filter((id) => id !== event.organizerId)];
}

// Everyone whose name the message shows.
function peopleIn(event: EventRecord): number[] {
  const suggesters = event.slots.flatMap((s) => (s.suggestedBy === null ? [] : [s.suggestedBy]));
  return [...new Set([...attendeeIds(event), ...suggesters])];
}

export interface MessageText {
  text: string;
  entities?: MessageEntity[]; // only when the event has a zone
}

// Builds message text, keeping track of where the date_time entities go.
class MessageBuilder {
  text = "";
  entities: MessageEntity[] = [];

  add(part: string): this {
    this.text += part;
    return this;
  }

  // Telegram counts offsets in UTF-16 code units, the same as JavaScript string lengths.
  time(part: string, utcMs: number, format: string): this {
    this.entities.push({ type: "date_time", offset: this.text.length, length: part.length, unix_time: Math.floor(utcMs / 1000), date_time_format: format });
    return this.add(part);
  }

  done(): MessageText {
    return { text: this.text, entities: this.entities.length > 0 ? this.entities : undefined };
  }
}

// A time in the message: "Saturday the 14th of December 2026 19:00 to 21:00".
// With a zone, Telegram apps show it in each reader's own time zone and language ("wDt": weekday,
// long date, time; "t": time only). Older apps show the text, in the short form ("Sat 14 Dec 19:00 to
// 21:00 CET") because Telegram refuses a formatted date that covers more than 31 characters.
function addSlotTime(message: MessageBuilder, slot: SlotTime, timeZone: string | null): void {
  const sameDay = slot.start.slice(0, 8) === slot.end.slice(0, 8);
  if (!timeZone) {
    const endText = sameDay ? clock(compactToMs(slot.end)) : formatDatetime(slot.end);
    message.add(`${formatDatetime(slot.start)} to ${endText}`);
    return;
  }
  const start = wallToUtcMs(slot.start, timeZone);
  const end = wallToUtcMs(slot.end, timeZone);
  const endText = sameDay ? clock(compactToMs(slot.end)) : shortDatetime(slot.end);
  message
    .time(shortDatetime(slot.start), start, "wDt")
    .add(" to ")
    .time(`${endText} ${zoneAt(timeZone, slot.end)}`, end, sameDay ? "t" : "wDt");
}

// The event message, with an optional line at the end saying what to pick.
function eventMessage(event: EventRecord, names: Names, hint?: string): MessageText {
  const attendees = attendeeIds(event).map((id) => nameOf(names, id));
  const attendeeLine = attendees.length > 0 ? attendees.join(", ") : "No RSVPs yet";
  const message = new MessageBuilder();

  if (event.slots.length === 1) {
    message.add(`📅 ${event.title}\n`);
    addSlotTime(message, event.slots[0], event.timeZone);
  } else {
    message.add(`📅 ${event.title}\n\nWhich times work? Tap the ones you can make.\n`);
    for (const slot of event.slots) {
      const by = slot.suggestedBy === null ? "" : ` (suggested by ${nameOf(names, slot.suggestedBy)})`;
      const voters = slot.voters.length > 0 ? `✅ ${slot.voters.map((v) => nameOf(names, v.userId)).join(", ")}` : "No one yet";
      message.add("\n• ");
      addSlotTime(message, slot, event.timeZone);
      message.add(`${by}\n   ${voters}`);
    }
  }
  message.add(`\n\nAttendees: ${attendeeLine}`);
  if (hint) message.add(`\n\n${hint}`);
  return message.done();
}

function slotLabel(event: EventRecord, slot: TimeSlot): string {
  const when = shortWhen(slot.start, event.timeZone);
  const count = slot.voters.length;
  return count > 0 ? `${when} (${count} in)` : when;
}

// Without a zone the times go as written, so Google Calendar opens them at that clock time in
// whatever zone the reader's calendar uses. With a zone they go in UTC, so the calendar converts
// them to the reader's zone.
function calendarTime(dt: string, timeZone: string | null): string {
  return timeZone ? `${msToCompact(wallToUtcMs(dt, timeZone))}Z` : stripZ(dt);
}

function googleCalendarUrl(title: string, time: SlotTime, emails: string[], timeZone: string | null): string {
  const dates = `${calendarTime(time.start, timeZone)}/${calendarTime(time.end, timeZone)}`;
  let url = `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(title)}&dates=${dates}`;
  if (emails.length > 0) url += `&add=${encodeURIComponent(emails.join(","))}`;
  return url;
}

// The guests are the people who are in for that time.
function slotCalendarUrl(event: EventRecord, slot: TimeSlot): string {
  const emails = slot.voters.flatMap((v) => (v.email ? [v.email] : []));
  return googleCalendarUrl(event.title, slot, emails, event.timeZone);
}

// --- WorldTimeBuddy ---
// The time zones button opens /zones/<event id> on this worker. That page reads the zone of whoever
// tapped it from their browser and comes back with ?tz=<zone>, and the worker sends them on to
// WorldTimeBuddy with the event's zone and theirs side by side, on the event's first time.

const WORLD_TIME_BUDDY = "https://www.worldtimebuddy.com";

const ZONES_PAGE = `<!DOCTYPE html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>Time zones</title>
<p>Opening WorldTimeBuddy...</p>
<script>location.replace("?tz=" + encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone));</script>`;

// WorldTimeBuddy names places by its own numbers. Its place search finds the city in a zone name.
async function worldTimeBuddyPlace(timeZone: string): Promise<string | null> {
  const res = await fetch(`${WORLD_TIME_BUDDY}/helper/locations?q=${encodeURIComponent(zoneCity(timeZone))}`);
  if (!res.ok) return null;
  const places = (await res.json()) as { id: string }[];
  return places[0]?.id ?? null;
}

// The first place is home: the selection is in its hours, counted from midnight on the event's day.
// WorldTimeBuddy fails on a selection past midnight, so a later end stops at 24.
function worldTimeBuddyUrl(event: EventRecord, places: string[]): string {
  const slot = event.slots[0];
  const midnight = dayToMs(slot.start);
  const hours = (dt: string) => Math.min(24, Math.round(((compactToMs(dt) - midnight) / 3_600_000) * 100) / 100);
  const date = `${slot.start.slice(0, 4)}-${slot.start.slice(4, 6)}-${slot.start.slice(6, 8)}`;
  return `${WORLD_TIME_BUDDY}/?qm=1&lid=${places.join(",")}&h=${places[0]}&date=${date}&sln=${hours(slot.start)}-${hours(slot.end)}`;
}

async function zonesPage(url: URL, store: Store): Promise<Response> {
  const eventId = url.pathname.slice("/zones/".length);
  const event = EVENT_ID_RE.test(eventId) ? await store.getEvent(eventId) : null;
  if (!event) return new Response(GONE_TEXT, { status: 404 });
  if (!event.timeZone) return new Response("This event has no time zone.", { status: 404 });

  const tz = url.searchParams.get("tz");
  if (tz === null) return new Response(ZONES_PAGE, { headers: { "Content-Type": "text/html; charset=utf-8" } });

  const visitorZone = resolveTimeZone(tz);
  const [eventPlace, visitorPlace] = await Promise.all([
    worldTimeBuddyPlace(event.timeZone),
    visitorZone && visitorZone !== event.timeZone ? worldTimeBuddyPlace(visitorZone) : null,
  ]);
  if (!eventPlace) return new Response(`WorldTimeBuddy doesn't know ${event.timeZone}.`, { status: 404 });
  const places = visitorPlace && visitorPlace !== eventPlace ? [eventPlace, visitorPlace] : [eventPlace];
  return Response.redirect(worldTimeBuddyUrl(event, places), 302);
}

// origin is this worker's own address, for the time zones button.
function eventKeyboard(event: EventRecord, origin: string): Keyboard {
  const emailButton: InlineKeyboardButton = { text: "Set your email", url: `https://t.me/${BOT_USERNAME}?start=set_email` };
  // Everyone sees it; only the organizer gets past it.
  const editButton: InlineKeyboardButton = { text: "Edit", callback_data: `e:${event.id}` };
  const zonesRow: Keyboard = event.timeZone ? [[{ text: "Compare time zones", url: `${origin}/zones/${event.id}` }]] : [];
  const canSuggest = !isFull(event);

  if (event.slots.length === 1) {
    const slot = event.slots[0];
    return [
      [
        { text: "I'm in", callback_data: `y:${event.id}:${slot.id}` },
        { text: "I'm out", callback_data: `n:${event.id}` },
      ],
      [...(canSuggest ? [{ text: "Suggest another time", callback_data: `s:${event.id}` }] : []), editButton],
      [{ text: "Save to Google Calendar", url: slotCalendarUrl(event, slot) }, emailButton],
      ...zonesRow,
    ];
  }

  return [
    ...event.slots.map((slot) => [{ text: slotLabel(event, slot), callback_data: `t:${event.id}:${slot.id}` }]),
    [
      { text: "I'm out", callback_data: `n:${event.id}` },
      ...(canSuggest ? [{ text: "Suggest a time", callback_data: `s:${event.id}` }] : []),
      editButton,
    ],
    [{ text: "Save to Google Calendar", callback_data: `c:${event.id}` }, emailButton],
    ...zonesRow,
  ];
}

// One Google Calendar link per time, for the calendar choice and the organizer's notice.
function calendarKeyboard(event: EventRecord): Keyboard {
  if (event.slots.length === 1) return [[{ text: "Save to Google Calendar", url: slotCalendarUrl(event, event.slots[0]) }]];
  return event.slots.map((slot) => [{ text: `📅 ${slotLabel(event, slot)}`, url: slotCalendarUrl(event, slot) }]);
}

function joinedNotice(event: EventRecord, slot: TimeSlot, attendeeName: string): string {
  if (event.slots.length === 1) return `${attendeeName} has joined your event "${event.title}". Send it out if you're done.`;
  return `${attendeeName} is in for ${shortWhen(slot.start, event.timeZone)} at your event "${event.title}". Send it out if you're done.`;
}

// --- Time picker and calendar choice ---
// Both happen on the event message itself: its buttons turn into the picker for a moment,
// and a line under the text says what to pick. Everyone in the chat sees the same buttons.

export interface View {
  hint: string;
  keyboard: Keyboard;
}

// Today where the event is: in its zone, or at home when it has none.
function eventToday(event: EventRecord, now: number): number {
  return dayToMs(todayDay(now, event.timeZone ?? HOME_TIME_ZONE));
}

// Starts a few days before the first time so the event's own days are in view, never before today.
function pickerStartDay(event: EventRecord, around?: string, now = Date.now()): string {
  const today = eventToday(event, now);
  const anchor = around ?? event.slots[0]?.start ?? msToDay(today);
  return msToDay(Math.max(today, dayToMs(anchor) - 3 * DAY_MS));
}

function cancelButton(event: EventRecord): InlineKeyboardButton {
  return { text: "✕ Cancel", callback_data: `x:${event.id}` };
}

function dayPickerView(event: EventRecord, from: string, now = Date.now()): View {
  const today = eventToday(event, now);
  const start = Math.max(dayToMs(from), today);
  const taken = new Set(event.slots.map((s) => s.start.slice(0, 8)));
  const days = Array.from({ length: 7 }, (_, i) => start + i * DAY_MS);
  const buttons = days.map((ms) => {
    const day = msToDay(ms);
    const label = shortDay(ms).split(" ").slice(0, 2).join(" "); // "Sat 14"
    return { text: taken.has(day) ? `${label} •` : label, callback_data: `pd:${event.id}:${day}` };
  });
  const nav: InlineKeyboardButton[] = [];
  if (start > today) nav.push({ text: "◀ Earlier", callback_data: `pw:${event.id}:${msToDay(Math.max(start - 7 * DAY_MS, today))}` });
  nav.push({ text: "Later ▶", callback_data: `pw:${event.id}:${msToDay(start + 7 * DAY_MS)}` });

  const marked = days.some((ms) => taken.has(msToDay(ms))) ? " Days with a • already have a time." : "";
  return {
    hint: `🕒 New time: pick a day (${shortDay(days[0])} to ${shortDay(days[6])}).${marked}`,
    keyboard: [...inRows(buttons, 4), nav, [cancelButton(event)]],
  };
}

function hourPickerView(event: EventRecord, day: string, now = Date.now()): View {
  const hours = Array.from({ length: 24 }, (_, h) => ({ text: `${pad2(h)}:00`, callback_data: `ph:${event.id}:${day}:${pad2(h)}` }));
  const rows = inRows(hours, 4);
  rows.push([{ text: "◀ Other day", callback_data: `pw:${event.id}:${pickerStartDay(event, day, now)}` }, cancelButton(event)]);
  return { hint: `🕒 New time on ${formatDay(day)}: pick the hour${pickerZone(day, event.timeZone)}.`, keyboard: rows };
}

function minutePickerView(event: EventRecord, day: string, hour: number): View {
  const hh = pad2(hour);
  return {
    hint: `🕒 New time on ${formatDay(day)}: pick the minutes${pickerZone(day, event.timeZone)}.`,
    keyboard: [
      [0, 15, 30, 45].map((m) => ({ text: `${hh}:${pad2(m)}`, callback_data: `pm:${event.id}:${day}:${hh}${pad2(m)}` })),
      [{ text: "◀ Other hour", callback_data: `pd:${event.id}:${day}` }, cancelButton(event)],
    ],
  };
}

function calendarView(event: EventRecord): View {
  return {
    hint: "📅 Pick the time to save. The people who are in for it are added as guests.",
    keyboard: [...calendarKeyboard(event), [{ text: "◀ Back", callback_data: `x:${event.id}` }]],
  };
}

// --- Editing (organizer only) ---

function editView(event: EventRecord): View {
  return {
    hint: "✏️ Editing. Tap a time to remove it, with its votes.",
    keyboard: [
      ...event.slots.map((slot) => [{ text: `✕ ${shortWhen(slot.start, event.timeZone)}`, callback_data: `er:${event.id}:${slot.id}` }]),
      [
        ...(isFull(event) ? [] : [{ text: "Add a time", callback_data: `s:${event.id}` }]),
        { text: `Time zone: ${event.timeZone ? zoneLabel(event, event.timeZone) : "none"}`, callback_data: `ez:${event.id}` },
      ],
      [{ text: "◀ Done", callback_data: `x:${event.id}` }],
    ],
  };
}

function zoneView(event: EventRecord): View {
  const pick = (timeZone: string | null, text: string) => ({
    text: timeZone === event.timeZone ? `✓ ${text}` : text,
    callback_data: `zs:${event.id}:${timeZone ?? "-"}`,
  });
  const first = clock(compactToMs(event.slots[0].start));
  return {
    hint: `🌐 Pick the time zone for these times. ${first} stays ${first}, in the zone you pick.`,
    keyboard: [
      ...inRows([pick(null, "No zone"), ...EDIT_TIME_ZONES.map((tz) => pick(tz, zoneLabel(event, tz)))], 2),
      [{ text: "◀ Back", callback_data: `e:${event.id}` }],
    ],
  };
}

const FULL_TEXT = `This event already has ${MAX_SLOTS} times, the most it can have.`;

// --- Event message helpers ---

async function userNames(telegram: TelegramClient, ids: number[]): Promise<Names> {
  const entries = await Promise.all(
    [...new Set(ids)].map(async (id): Promise<[number, string]> => {
      try {
        const chat = await telegram.getChat(id);
        return [id, chat.first_name ?? "Unknown"];
      } catch {
        return [id, "Unknown"];
      }
    })
  );
  return new Map(entries);
}

// Redraws the event message. With a view, the buttons show that view instead of the usual ones.
async function refreshEventMessage(
  telegram: TelegramClient,
  store: Store,
  eventId: string,
  inlineMessageId: string,
  origin: string,
  view?: (event: EventRecord) => View,
): Promise<EventRecord | null> {
  const event = await store.getEvent(eventId);
  if (!event) return null;
  const names = await userNames(telegram, peopleIn(event));
  const shown = view?.(event);
  const message = eventMessage(event, names, shown?.hint);
  await telegram.editMessageText(inlineMessageId, message.text, { inline_keyboard: shown ? shown.keyboard : eventKeyboard(event, origin) }, message.entities);
  return event;
}

async function notifyOrganizer(telegram: TelegramClient, event: EventRecord, slotId: number, attendee: TelegramUser): Promise<void> {
  if (attendee.id === event.organizerId) return;
  const slot = event.slots.find((s) => s.id === slotId);
  if (!slot) return;
  await telegram.sendMessage(event.organizerId, joinedNotice(event, slot, attendee.first_name), {
    inline_keyboard: calendarKeyboard(event),
  });
}

// --- Bot logic ---

const EMAIL_PROMPT = "Reply to this message with your email address (e.g. you@example.com).";
const NO_EMAIL_ALERT = "Please set your email first! Tap \"Set email\" below to DM me.";
const GONE_TEXT = "I can't find that event anymore.";
const GONE_TIME_TEXT = "That time is no longer on the list.";
const ONLY_TIME_TEXT = "An event needs at least one time. Add the new time first, then remove this one.";

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function isEmailPromptReply(message: TelegramMessage): boolean {
  const replied = message.reply_to_message;
  return replied?.from?.is_bot === true && replied.text === EMAIL_PROMPT;
}

async function promptForEmail(telegram: TelegramClient, chatId: number): Promise<void> {
  await telegram.sendMessage(chatId, EMAIL_PROMPT, {
    force_reply: true,
    input_field_placeholder: "you@example.com",
  });
}

async function saveEmail(telegram: TelegramClient, store: Store, chatId: number, userId: number, email: string): Promise<void> {
  if (!isValidEmail(email)) {
    await telegram.sendMessage(chatId, "That doesn't look like an email. Try again: /set_email user@example.com");
    return;
  }
  await store.setEmail(userId, email);
  await telegram.sendMessage(chatId, `Email set to ${email}`);
}

async function handleMessage(message: TelegramMessage, telegram: TelegramClient, store: Store): Promise<void> {
  const chatId = message.chat.id;
  const userId = message.from?.id ?? chatId;
  const text = message.text?.trim() ?? "";

  if (!text) return;

  if (isEmailPromptReply(message)) {
    await saveEmail(telegram, store, chatId, userId, text);
    return;
  }

  if (!text.startsWith("/")) return;

  const spaceIndex = text.indexOf(" ");
  const command = (spaceIndex === -1 ? text : text.substring(0, spaceIndex)).replace(/@.*$/, "");
  const args = spaceIndex === -1 ? "" : text.substring(spaceIndex + 1).trim();

  switch (command) {
    case "/start":
      if (args === "set_email") {
        await promptForEmail(telegram, chatId);
        return;
      }
      await telegram.sendMessage(
        chatId,
        `Welcome! I create calendar events and group invites.\nSet your email first: /set_email your@email.com\nThen type @${BOT_USERNAME} in any chat to create events!`,
      );
      break;

    case "/set_email": {
      if (!args) {
        await promptForEmail(telegram, chatId);
        return;
      }
      await saveEmail(telegram, store, chatId, userId, args);
      break;
    }

    case "/get_email": {
      const email = (await store.getUser(userId))?.email ?? null;
      await telegram.sendMessage(chatId, email ? `Your email: ${email}` : "No email set. Use /set_email");
      break;
    }

    default:
      await telegram.sendMessage(chatId, "Unknown command. Try /start");
  }
}

async function handleInlineQuery(query: TelegramInlineQuery, telegram: TelegramClient, store: Store, ai: Ai, origin: string): Promise<void> {
  if (!query.query.trim()) {
    await telegram.answerInlineQuery(query.id, []);
    return;
  }

  try {
    const { title, times, timeZone } = await parseEventWithAI(ai, query.query);
    // Stored now because the buttons only carry the event id. Unsent drafts are cleaned up later.
    const event = await store.createEvent(query.from.id, title, times, timeZone);
    const names: Names = new Map([[query.from.id, query.from.first_name ?? "Unknown"]]);
    const message = eventMessage(event, names);

    const result: InlineQueryResultArticle = {
      type: "article",
      id: event.id,
      title: event.title,
      description: event.slots.map((s) => shortWhen(s.start, event.timeZone)).join(" or "),
      input_message_content: {
        message_text: message.text,
        entities: message.entities,
      },
      reply_markup: {
        inline_keyboard: eventKeyboard(event, origin),
      },
    };

    await telegram.answerInlineQuery(query.id, [result]);
    await store.deleteStaleDrafts();
  } catch (err) {
    console.error(`Inline query "${query.query}" failed:`, err);
    if (DEBUG) {
      const msg = err instanceof Error ? err.message : String(err);
      await telegram.answerInlineQuery(query.id, [
        {
          type: "article",
          id: crypto.randomUUID(),
          title: "Error",
          description: msg,
          input_message_content: { message_text: `Error: ${msg}` },
        },
      ]);
      return;
    }
    await telegram.answerInlineQuery(query.id, []);
  }
}

async function handleChosenInlineResult(result: TelegramChosenInlineResult, store: Store): Promise<void> {
  if (!result.inline_message_id) return;
  await store.linkInlineMessage(result.result_id, result.inline_message_id);
}

// One button tap. show redraws the message (with a view, the buttons show that view instead of the
// usual ones) and answers the tap; reply only answers it. An alert needs OK to close.
interface Tap {
  from: TelegramUser;
  event: EventRecord;
  show(view?: (event: EventRecord) => View, text?: string, alert?: boolean): Promise<EventRecord | null>;
  reply(text?: string, alert?: boolean): Promise<void>;
}

// "I'm in" (mode "in") or a tap on one of several times (mode "toggle").
async function vote(tap: Tap, telegram: TelegramClient, store: Store, slotId: number, mode: "in" | "toggle") {
  const { from, event } = tap;
  const slot = event.slots.find((s) => s.id === slotId);
  if (!slot) return tap.reply(GONE_TIME_TEXT, true);
  const label = event.slots.length === 1 ? "" : ` for ${shortWhen(slot.start, event.timeZone)}`;
  const alreadyIn = slot.voters.some((v) => v.userId === from.id);

  if (alreadyIn && mode === "toggle") {
    await store.removeVote(slot.id, from.id);
    return tap.show(undefined, `You're out${label}`);
  }
  if (!alreadyIn) {
    if (!(await store.getUser(from.id))?.email) return tap.reply(NO_EMAIL_ALERT, true);
    await store.addVote(slot.id, from.id);
  }
  const updated = await tap.show(undefined, `You're in${label}!`);
  if (!alreadyIn && updated) await notifyOrganizer(telegram, updated, slot.id, from);
}

// The last picker tap: adds the time, counts the person in for it, and puts the usual buttons back.
async function suggestTime(tap: Tap, store: Store, day: string, hour: number, minute: number) {
  const { from, event } = tap;
  const start = msToCompact(dayToMs(day) + (hour * 60 + minute) * 60_000);
  const isNew = !event.slots.some((s) => s.start === start);
  if (isNew && isFull(event)) return tap.show(undefined, FULL_TEXT, true);

  const time = { start, end: msToCompact(compactToMs(start) + slotDurationMs(event.slots[0])) };
  const { slotId } = await store.addSlot(event.id, time, from.id);
  const email = (await store.getUser(from.id))?.email;
  if (email) await store.addVote(slotId, from.id);

  const when = shortWhen(start, event.timeZone);
  if (!email) return tap.show(undefined, `Added ${when}. Set your email to join it.`, true);
  return tap.show(undefined, isNew ? `Added ${when}, you're in for it!` : `You're in for ${when}!`);
}

// Messages sent before time slots existed turn into a stored event on their first tap.
async function resolveCallback(callback: Callback, inlineMessageId: string, store: Store): Promise<Exclude<Callback, { action: "legacy" }>> {
  if (callback.action !== "legacy") return callback;
  const eventId = await store.upgradeLegacyEvent(inlineMessageId, callback.organizerId, callback.title, callback.time);
  if (callback.vote === "n") return { action: "n", eventId };
  const event = (await store.getEvent(eventId))!;
  return { action: "y", eventId, slotId: event.slots[0].id };
}

// Everyone sees the same buttons, so anyone can tap these; only the organizer gets past the check.
const ORGANIZER_ACTIONS: ReadonlySet<Callback["action"]> = new Set(["e", "ez", "er", "zs"]);

async function handleCallbackQuery(callbackQuery: TelegramCallbackQuery, telegram: TelegramClient, store: Store, origin: string) {
  const { id: queryId, from, inline_message_id: inlineMessageId, data } = callbackQuery;
  const reply = (text?: string, alert?: boolean) => telegram.answerCallbackQuery(queryId, text, alert);
  const parsed = data ? parseCallback(data) : null;
  if (!parsed || !inlineMessageId) return reply("Something went wrong.", true);

  const callback = await resolveCallback(parsed, inlineMessageId, store);
  const event = await store.getEvent(callback.eventId);
  if (!event) return reply(GONE_TEXT, true);
  if (!event.inlineMessageId) await store.linkInlineMessage(event.id, inlineMessageId);

  const tap: Tap = {
    from,
    event,
    reply,
    async show(view, text, alert) {
      const updated = await refreshEventMessage(telegram, store, event.id, inlineMessageId, origin, view);
      await reply(text, alert);
      return updated;
    },
  };

  if (ORGANIZER_ACTIONS.has(callback.action) && from.id !== event.organizerId) {
    const names = await userNames(telegram, [event.organizerId]);
    return reply(`Only ${nameOf(names, event.organizerId)} can edit this event.`, true);
  }

  switch (callback.action) {
    case "y":
    case "t":
      return vote(tap, telegram, store, callback.slotId, callback.action === "y" ? "in" : "toggle");
    case "n":
      await store.removeAllVotes(event.id, from.id);
      return tap.show(undefined, "You're out");
    case "s":
      return isFull(event) ? reply(FULL_TEXT, true) : tap.show((e) => dayPickerView(e, pickerStartDay(e)));
    case "pw": {
      const { day } = callback;
      return tap.show((e) => dayPickerView(e, day));
    }
    case "pd": {
      const { day } = callback;
      return tap.show((e) => hourPickerView(e, day));
    }
    case "ph": {
      const { day, hour } = callback;
      return tap.show((e) => minutePickerView(e, day, hour));
    }
    case "pm":
      return suggestTime(tap, store, callback.day, callback.hour, callback.minute);
    case "c":
      return tap.show(calendarView);
    case "x":
      return tap.show();
    case "e":
      return tap.show(editView);
    case "ez":
      return tap.show(zoneView);
    case "er": {
      const slot = event.slots.find((s) => s.id === callback.slotId);
      if (!slot) return tap.show(editView, GONE_TIME_TEXT, true);
      if (event.slots.length === 1) return reply(ONLY_TIME_TEXT, true);
      await store.removeSlot(event.id, slot.id);
      return tap.show(editView, `Removed ${shortWhen(slot.start, event.timeZone)}`);
    }
    case "zs": {
      const { timeZone } = callback;
      await store.setTimeZone(event.id, timeZone);
      return tap.show(editView, timeZone ? `Times are now in ${zoneLabel(event, timeZone)}.` : "Times now have no zone.");
    }
  }
}

// origin is this worker's own address, like https://telegram-invite.example.workers.dev.
async function handleUpdate(update: TelegramUpdate, telegram: TelegramClient, store: Store, ai: Ai, origin: string): Promise<void> {
  if (update.callback_query) {
    await handleCallbackQuery(update.callback_query, telegram, store, origin);
  } else if (update.chosen_inline_result) {
    await handleChosenInlineResult(update.chosen_inline_result, store);
  } else if (update.inline_query) {
    await handleInlineQuery(update.inline_query, telegram, store, ai, origin);
  } else if (update.message) {
    await handleMessage(update.message, telegram, store);
  }
}

// --- Worker entry point ---

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/webhook") {
      const update: TelegramUpdate = await request.json();
      const telegram = new TelegramClient(env.BOT_TOKEN);
      const store = new Store(env.DB);
      ctx.waitUntil(handleUpdate(update, telegram, store, env.AI, url.origin));
      return new Response("OK", { status: 200 });
    }

    if (request.method === "GET" && url.pathname === "/") {
      return new Response("Bot is running");
    }

    if (request.method === "GET" && url.pathname.startsWith("/zones/")) {
      return zonesPage(url, new Store(env.DB));
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
