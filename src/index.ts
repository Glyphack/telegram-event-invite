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
} from "./telegram";

const DEBUG = true;
const BOT_USERNAME = "tinyinvitebot";
export const MAX_SLOTS = 8;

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

// Floating local wall-clock times, YYYYMMDDTHHmmSS (no timezone).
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

export function todayDay(now = Date.now()): string {
  return msToDay(now);
}

export function isoToCompact(iso: string): string {
  const m = iso.trim().match(/(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) throw new Error(`Invalid datetime from model: ${iso}`);
  return `${m[1]}${m[2]}${m[3]}T${m[4]}${m[5]}${m[6] ?? "00"}`;
}

function clock(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`;
}

// "Saturday the 14th of December 2026"
export function formatDay(dayOrDatetime: string): string {
  const d = new Date(dayToMs(dayOrDatetime));
  const day = d.getUTCDate();
  const suffix = day === 1 || day === 21 || day === 31 ? "st" : day === 2 || day === 22 ? "nd" : day === 3 || day === 23 ? "rd" : "th";
  return `${DAYS[d.getUTCDay()]} the ${day}${suffix} of ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

export function formatDatetime(dt: string): string {
  return `${formatDay(dt)} ${clock(compactToMs(dt))}`;
}

// "Sat 14 Dec"
function shortDay(ms: number): string {
  const d = new Date(ms);
  return `${DAYS[d.getUTCDay()].slice(0, 3)} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()].slice(0, 3)}`;
}

// "Sat 14 Dec 19:00", short enough for a button.
export function shortDatetime(dt: string): string {
  const ms = compactToMs(dt);
  return `${shortDay(ms)} ${clock(ms)}`;
}

// "Saturday the 14th of December 2026 19:00 to 21:00"
export function formatSlot(slot: SlotTime): string {
  const sameDay = slot.start.slice(0, 8) === slot.end.slice(0, 8);
  return `${formatDatetime(slot.start)} to ${sameDay ? clock(compactToMs(slot.end)) : formatDatetime(slot.end)}`;
}

function slotDurationMs(slot: SlotTime | undefined): number {
  if (!slot) return 60 * 60_000;
  const ms = compactToMs(slot.end) - compactToMs(slot.start);
  return ms > 0 ? ms : 60 * 60_000;
}

// --- Event IDs ---
// Short and alphanumeric so they fit in callback data and in /start deep links.

const ID_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

export function newEventId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return Array.from(bytes, (b) => ID_ALPHABET[b % ID_ALPHABET.length]).join("");
}

// --- Store ---

interface EventRow {
  id: string;
  organizer_id: number;
  title: string;
  inline_message_id: string | null;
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

export class Store {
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
  async createEvent(organizerId: number, title: string, times: SlotTime[]): Promise<EventRecord> {
    const id = newEventId();
    await this.db.batch([
      this.db.prepare("INSERT INTO events (id, organizer_id, title) VALUES (?, ?, ?)").bind(id, organizerId, title),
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
      this.db.prepare("SELECT id, organizer_id, title, inline_message_id FROM events WHERE id = ?").bind(id),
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

  // Remembers where the event was posted, so suggestions made in the private chat
  // can update the shared message.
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

interface ParsedEvent {
  title: string;
  times: { start: string; end: string }[]; // ISO local datetimes, as the model wrote them
}

function buildSystemPrompt(reference: Date): string {
  const today = new Intl.DateTimeFormat("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric", timeZone: "UTC" }).format(reference);
  return `You turn the user's text into a calendar event. Today is ${today}.

The user may give one time, or several alternative times for people to choose from.
Work out the actual calendar date of each time the user means, then return it as a concrete date and time.

Return ONLY a JSON object with these fields and nothing else:
- "title": a short event title taken from the text.
- "times": a list with one entry per time the user offers. Each entry has:
  - "start": the start as a local datetime in the format YYYY-MM-DDTHH:MM:SS (24-hour, no timezone).
  - "end": the end in the same format.

Rules:
- Resolve relative dates like "tomorrow", "next monday", or "in 3 days" into the real date using today's date above.
- Use the exact clock time the user said. Never convert time zones.
- When the user offers alternatives, such as "at 7 or 8pm" or "saturday or sunday at 6", add one entry per alternative.
- A range such as "from 7 to 9" is one entry with that start and end, not two entries.
- If the user gives no time, use 12:00:00.
- If the user gives no end time, make "end" one hour after "start".

No prose, no explanation, only the JSON object.`;
}

export function parseModelEvent(raw: unknown): ParsedEvent {
  const text = typeof raw === "string" ? raw : JSON.stringify(raw);
  const json = text.replace(/<think>[\s\S]*?<\/think>/g, "").match(/\{[\s\S]*\}/)?.[0];
  if (!json) throw new Error("model returned no JSON");
  const obj = JSON.parse(json) as Record<string, unknown>;
  // Also accept a single top-level start/end, the shape used before multiple times.
  const entries: unknown[] = Array.isArray(obj.times) ? obj.times : [obj];
  const times = entries
    .filter((t): t is Record<string, unknown> => typeof t === "object" && t !== null && typeof (t as Record<string, unknown>).start === "string")
    .map((t) => ({ start: t.start as string, end: typeof t.end === "string" ? t.end : "" }));
  if (times.length === 0) throw new Error("model returned no start time");
  return { title: typeof obj.title === "string" ? obj.title : "", times };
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

// Turns the model's times into sorted, de-duplicated slots.
export function toSlotTimes(times: { start: string; end: string }[]): SlotTime[] {
  const byStart = new Map<string, SlotTime>();
  for (const t of times) {
    let start: string;
    try {
      start = isoToCompact(t.start);
    } catch {
      continue;
    }
    let end: string;
    try {
      end = isoToCompact(t.end);
    } catch {
      end = "";
    }
    if (!end || compactToMs(end) <= compactToMs(start)) end = msToCompact(compactToMs(start) + 60 * 60_000);
    if (!byStart.has(start)) byStart.set(start, { start, end });
  }
  const slots = [...byStart.values()].sort((a, b) => a.start.localeCompare(b.start)).slice(0, MAX_SLOTS);
  if (slots.length === 0) throw new Error("model returned no valid time");
  return slots;
}

async function parseEventWithAI(ai: Ai, query: string): Promise<{ title: string; times: SlotTime[] }> {
  const parsed = await extractEvent(ai, query, new Date());
  return { title: parsed.title.trim() || "Event", times: toSlotTimes(parsed.times) };
}

// --- Callback data ---
// Telegram caps callback_data at 64 bytes, so buttons carry the event id and the store
// holds the rest.
//   y:<event>:<slot>   I'm in (single-time events)
//   t:<event>:<slot>   toggle a time (events with several times)
//   n:<event>          I'm out of every time
//   s:<event>          suggest a time (opens the private chat)
//   c:<event>          save to calendar (opens the private chat)
//   pw:<event>:<day>   picker: show 7 days from <day>
//   pd:<event>:<day>   picker: day chosen, show hours
//   ph:<event>:<day>:<HH>      picker: hour chosen, show minutes
//   pm:<event>:<day>:<HHmm>    picker: time chosen, add it
// Older messages use y|n:<title>:<start epoch>:<end epoch>:<organizer>.

export type Callback =
  | { action: "legacy"; vote: "y" | "n"; title: string; time: SlotTime; organizerId: number }
  | { action: "y" | "t"; eventId: string; slotId: number }
  | { action: "n" | "s" | "c"; eventId: string }
  | { action: "pw" | "pd"; eventId: string; day: string }
  | { action: "ph"; eventId: string; day: string; hour: number }
  | { action: "pm"; eventId: string; day: string; hour: number; minute: number };

const EVENT_ID_RE = /^[A-Za-z0-9]{1,32}$/;
const DAY_RE = /^\d{8}$/;

export function parseCallback(data: string): Callback | null {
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
    case "t": {
      const slotId = Number(parts[2]);
      return parts.length === 3 && Number.isInteger(slotId) ? { action, eventId, slotId } : null;
    }
    case "n":
    case "s":
    case "c":
      return parts.length === 2 ? { action, eventId } : null;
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

type Names = Map<number, string>;
type Keyboard = InlineKeyboardButton[][];

function nameOf(names: Names, userId: number): string {
  return names.get(userId) ?? "Unknown";
}

// Everyone who is in for at least one time, organizer first.
export function attendeeIds(event: EventRecord): number[] {
  const ids = [...new Set(event.slots.flatMap((s) => s.voters.map((v) => v.userId)))];
  return [...ids.filter((id) => id === event.organizerId), ...ids.filter((id) => id !== event.organizerId)];
}

// Everyone whose name the message shows.
function peopleIn(event: EventRecord): number[] {
  const suggesters = event.slots.flatMap((s) => (s.suggestedBy === null ? [] : [s.suggestedBy]));
  return [...new Set([...attendeeIds(event), ...suggesters])];
}

export function eventText(event: EventRecord, names: Names): string {
  const attendees = attendeeIds(event).map((id) => nameOf(names, id));
  const attendeeLine = attendees.length > 0 ? attendees.join(", ") : "No RSVPs yet";

  if (event.slots.length === 1) {
    return `📅 ${event.title}\n${formatSlot(event.slots[0])}\n\nAttendees: ${attendeeLine}`;
  }

  const slotLines = event.slots.map((slot) => {
    const by = slot.suggestedBy === null ? "" : ` (suggested by ${nameOf(names, slot.suggestedBy)})`;
    const voters = slot.voters.length > 0 ? `✅ ${slot.voters.map((v) => nameOf(names, v.userId)).join(", ")}` : "No one yet";
    return `• ${formatSlot(slot)}${by}\n   ${voters}`;
  });
  return `📅 ${event.title}\n\nWhich times work? Tap the ones you can make.\n\n${slotLines.join("\n")}\n\nAttendees: ${attendeeLine}`;
}

function slotLabel(slot: TimeSlot): string {
  const count = slot.voters.length;
  return count > 0 ? `${shortDatetime(slot.start)} (${count} in)` : shortDatetime(slot.start);
}

export function googleCalendarUrl(title: string, time: SlotTime, emails: string[]): string {
  const dates = `${stripZ(time.start)}/${stripZ(time.end)}`;
  let url = `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(title)}&dates=${dates}`;
  if (emails.length > 0) url += `&add=${encodeURIComponent(emails.join(","))}`;
  return url;
}

// The guests are the people who are in for that time.
function slotCalendarUrl(event: EventRecord, slot: TimeSlot): string {
  const emails = slot.voters.flatMap((v) => (v.email ? [v.email] : []));
  return googleCalendarUrl(event.title, slot, emails);
}

export function eventKeyboard(event: EventRecord): Keyboard {
  const emailButton: InlineKeyboardButton = { text: "Set your email", url: `https://t.me/${BOT_USERNAME}?start=set_email` };
  const canSuggest = event.slots.length < MAX_SLOTS;

  if (event.slots.length === 1) {
    const slot = event.slots[0];
    return [
      [
        { text: "I'm in", callback_data: `y:${event.id}:${slot.id}` },
        { text: "I'm out", callback_data: `n:${event.id}` },
      ],
      ...(canSuggest ? [[{ text: "Suggest another time", callback_data: `s:${event.id}` }]] : []),
      [{ text: "Save to Google Calendar", url: slotCalendarUrl(event, slot) }, emailButton],
    ];
  }

  return [
    ...event.slots.map((slot) => [{ text: slotLabel(slot), callback_data: `t:${event.id}:${slot.id}` }]),
    [
      { text: "I'm out", callback_data: `n:${event.id}` },
      ...(canSuggest ? [{ text: "Suggest a time", callback_data: `s:${event.id}` }] : []),
    ],
    [{ text: "Save to Google Calendar", callback_data: `c:${event.id}` }, emailButton],
  ];
}

// One Google Calendar link per time, for the private chat.
export function calendarKeyboard(event: EventRecord): Keyboard {
  if (event.slots.length === 1) return [[{ text: "Save to Google Calendar", url: slotCalendarUrl(event, event.slots[0]) }]];
  return event.slots.map((slot) => [{ text: `📅 ${slotLabel(slot)}`, url: slotCalendarUrl(event, slot) }]);
}

export function calendarPickerText(event: EventRecord): string {
  return `Which time of "${event.title}" do you want in your calendar? The people who are in for that time are added as guests.`;
}

export function joinedNotice(event: EventRecord, slot: TimeSlot, attendeeName: string): string {
  if (event.slots.length === 1) return `${attendeeName} has joined your event "${event.title}". Send it out if you're done.`;
  return `${attendeeName} is in for ${shortDatetime(slot.start)} at your event "${event.title}". Send it out if you're done.`;
}

export function suggestedNotice(event: EventRecord, slot: SlotTime, suggesterName: string): string {
  return `${suggesterName} suggested ${formatSlot(slot)} for your event "${event.title}".`;
}

// --- Time picker (private chat) ---

export interface View {
  text: string;
  keyboard: Keyboard;
}

// Starts a few days before the first time so the event's own days are in view, never before today.
export function pickerStartDay(event: EventRecord, around?: string, now = Date.now()): string {
  const today = dayToMs(todayDay(now));
  const anchor = around ?? event.slots[0]?.start ?? todayDay(now);
  return msToDay(Math.max(today, dayToMs(anchor) - 3 * DAY_MS));
}

function pickerHeader(event: EventRecord): string {
  const times = event.slots.map((s) => `• ${shortDatetime(s.start)}`).join("\n");
  return `Suggest a time for "${event.title}".\n\nTimes so far:\n${times}`;
}

export function dayPickerView(event: EventRecord, from: string, now = Date.now()): View {
  const today = dayToMs(todayDay(now));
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

  const hint = days.some((ms) => taken.has(msToDay(ms))) ? "\nDays with a • already have a time." : "";
  return {
    text: `${pickerHeader(event)}\n\nPick a day (${shortDay(days[0])} to ${shortDay(days[6])}):${hint}`,
    keyboard: [buttons.slice(0, 4), buttons.slice(4), nav],
  };
}

export function hourPickerView(event: EventRecord, day: string, now = Date.now()): View {
  const hours = Array.from({ length: 24 }, (_, h) => ({ text: `${pad2(h)}:00`, callback_data: `ph:${event.id}:${day}:${pad2(h)}` }));
  const rows: Keyboard = [];
  for (let i = 0; i < hours.length; i += 4) rows.push(hours.slice(i, i + 4));
  rows.push([{ text: "◀ Other day", callback_data: `pw:${event.id}:${pickerStartDay(event, day, now)}` }]);
  return { text: `${pickerHeader(event)}\n\nWhat time on ${formatDay(day)}?`, keyboard: rows };
}

export function minutePickerView(event: EventRecord, day: string, hour: number): View {
  const hh = pad2(hour);
  return {
    text: `${pickerHeader(event)}\n\nWhat time on ${formatDay(day)}?`,
    keyboard: [
      [0, 15, 30, 45].map((m) => ({ text: `${hh}:${pad2(m)}`, callback_data: `pm:${event.id}:${day}:${hh}${pad2(m)}` })),
      [{ text: "◀ Other hour", callback_data: `pd:${event.id}:${day}` }],
    ],
  };
}

function suggestMoreKeyboard(event: EventRecord, now = Date.now()): Keyboard {
  if (event.slots.length >= MAX_SLOTS) return [];
  return [[{ text: "Suggest another time", callback_data: `pw:${event.id}:${pickerStartDay(event, undefined, now)}` }]];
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

// Redraws the shared message: the one that was tapped, or else the one the event was posted as.
async function refreshEventMessage(telegram: TelegramClient, store: Store, eventId: string, inlineMessageId?: string): Promise<EventRecord | null> {
  const event = await store.getEvent(eventId);
  const target = inlineMessageId ?? event?.inlineMessageId;
  if (!event || !target) return event;
  const names = await userNames(telegram, peopleIn(event));
  await telegram.editMessageText(target, eventText(event, names), { inline_keyboard: eventKeyboard(event) });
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

export function isValidEmail(email: string): boolean {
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

// /start s_<event>: the private chat side of "Suggest a time".
async function startSuggest(telegram: TelegramClient, store: Store, chatId: number, eventId: string): Promise<void> {
  const event = await store.getEvent(eventId);
  if (!event) {
    await telegram.sendMessage(chatId, GONE_TEXT);
    return;
  }
  if (event.slots.length >= MAX_SLOTS) {
    await telegram.sendMessage(chatId, FULL_TEXT);
    return;
  }
  const view = dayPickerView(event, pickerStartDay(event));
  await telegram.sendMessage(chatId, view.text, { inline_keyboard: view.keyboard });
}

// /start c_<event>: the private chat side of "Save to Google Calendar" for events with several times.
async function startCalendar(telegram: TelegramClient, store: Store, chatId: number, eventId: string): Promise<void> {
  const event = await store.getEvent(eventId);
  if (!event) {
    await telegram.sendMessage(chatId, GONE_TEXT);
    return;
  }
  await telegram.sendMessage(chatId, calendarPickerText(event), { inline_keyboard: calendarKeyboard(event) });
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
      if (args.startsWith("s_")) {
        await startSuggest(telegram, store, chatId, args.slice(2));
        return;
      }
      if (args.startsWith("c_")) {
        await startCalendar(telegram, store, chatId, args.slice(2));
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

async function handleInlineQuery(query: TelegramInlineQuery, telegram: TelegramClient, store: Store, ai: Ai): Promise<void> {
  if (!query.query.trim()) {
    await telegram.answerInlineQuery(query.id, []);
    return;
  }

  try {
    const { title, times } = await parseEventWithAI(ai, query.query);
    // Stored now because the buttons only carry the event id. Unsent drafts are cleaned up later.
    const event = await store.createEvent(query.from.id, title, times);
    const names: Names = new Map([[query.from.id, query.from.first_name ?? "Unknown"]]);

    const result: InlineQueryResultArticle = {
      type: "article",
      id: event.id,
      title: event.title,
      description: event.slots.map((s) => shortDatetime(s.start)).join(" or "),
      input_message_content: {
        message_text: eventText(event, names),
      },
      reply_markup: {
        inline_keyboard: eventKeyboard(event),
      },
    };

    await telegram.answerInlineQuery(query.id, [result]);
    await store.deleteStaleDrafts();
  } catch (err) {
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

// "I'm in" (mode "in") or a tap on one of several times (mode "toggle").
async function vote(
  telegram: TelegramClient,
  store: Store,
  queryId: string,
  from: TelegramUser,
  inlineMessageId: string,
  event: EventRecord,
  slotId: number,
  mode: "in" | "toggle",
): Promise<void> {
  const slot = event.slots.find((s) => s.id === slotId);
  if (!slot) {
    await telegram.answerCallbackQuery(queryId, "That time is no longer on the list.", true);
    return;
  }
  const label = event.slots.length === 1 ? "" : ` for ${shortDatetime(slot.start)}`;
  const alreadyIn = slot.voters.some((v) => v.userId === from.id);

  if (alreadyIn && mode === "toggle") {
    await store.removeVote(slot.id, from.id);
    await refreshEventMessage(telegram, store, event.id, inlineMessageId);
    await telegram.answerCallbackQuery(queryId, `You're out${label}`);
    return;
  }

  if (!alreadyIn) {
    const user = await store.getUser(from.id);
    if (!user?.email) {
      await telegram.answerCallbackQuery(queryId, NO_EMAIL_ALERT, true);
      return;
    }
    await store.addVote(slot.id, from.id);
  }
  const updated = await refreshEventMessage(telegram, store, event.id, inlineMessageId);
  if (!alreadyIn && updated) await notifyOrganizer(telegram, updated, slot.id, from);
  await telegram.answerCallbackQuery(queryId, `You're in${label}!`);
}

async function handleSharedButton(
  callback: Exclude<Callback, { action: "legacy" | "pw" | "pd" | "ph" | "pm" }>,
  event: EventRecord,
  callbackQuery: TelegramCallbackQuery,
  inlineMessageId: string,
  telegram: TelegramClient,
  store: Store,
): Promise<void> {
  const { id: queryId, from } = callbackQuery;
  if (!event.inlineMessageId) await store.linkInlineMessage(event.id, inlineMessageId);

  switch (callback.action) {
    case "y":
    case "t":
      await vote(telegram, store, queryId, from, inlineMessageId, event, callback.slotId, callback.action === "y" ? "in" : "toggle");
      return;
    case "n":
      await store.removeAllVotes(event.id, from.id);
      await refreshEventMessage(telegram, store, event.id, inlineMessageId);
      await telegram.answerCallbackQuery(queryId, "You're out");
      return;
    case "s":
      if (event.slots.length >= MAX_SLOTS) {
        await telegram.answerCallbackQuery(queryId, FULL_TEXT, true);
        return;
      }
      await telegram.answerCallbackQuery(queryId, undefined, false, `https://t.me/${BOT_USERNAME}?start=s_${event.id}`);
      return;
    case "c":
      await telegram.answerCallbackQuery(queryId, undefined, false, `https://t.me/${BOT_USERNAME}?start=c_${event.id}`);
      return;
  }
}

async function handlePickerButton(
  callback: Extract<Callback, { action: "pw" | "pd" | "ph" | "pm" }>,
  event: EventRecord,
  callbackQuery: TelegramCallbackQuery,
  message: TelegramMessage,
  telegram: TelegramClient,
  store: Store,
): Promise<void> {
  const { id: queryId, from } = callbackQuery;
  const show = (view: View) => telegram.editChatMessage(message.chat.id, message.message_id, view.text, { inline_keyboard: view.keyboard });

  switch (callback.action) {
    case "pw":
      await show(dayPickerView(event, callback.day));
      break;
    case "pd":
      await show(hourPickerView(event, callback.day));
      break;
    case "ph":
      await show(minutePickerView(event, callback.day, callback.hour));
      break;
    case "pm": {
      const start = msToCompact(dayToMs(callback.day) + (callback.hour * 60 + callback.minute) * 60_000);
      const isNew = !event.slots.some((s) => s.start === start);
      if (isNew && event.slots.length >= MAX_SLOTS) {
        await show({ text: FULL_TEXT, keyboard: [] });
        break;
      }
      const time = { start, end: msToCompact(compactToMs(start) + slotDurationMs(event.slots[0])) };
      const { slotId, added } = await store.addSlot(event.id, time, from.id);
      const email = (await store.getUser(from.id))?.email;
      if (email) await store.addVote(slotId, from.id);

      const updated = (await refreshEventMessage(telegram, store, event.id)) ?? event;
      const slot = updated.slots.find((s) => s.id === slotId) ?? { ...time };
      const status = added ? `Added ${formatSlot(slot)} to "${event.title}".` : `${formatSlot(slot)} is already on the list for "${event.title}".`;
      const join = email ? " You're in for it." : "\nSet your email with /set_email so you can join it.";
      await show({ text: `${status}${join}`, keyboard: suggestMoreKeyboard(updated) });
      if (added && from.id !== event.organizerId) {
        await telegram.sendMessage(event.organizerId, suggestedNotice(event, slot, from.first_name));
      }
      break;
    }
  }
  await telegram.answerCallbackQuery(queryId);
}

async function handleCallbackQuery(callbackQuery: TelegramCallbackQuery, telegram: TelegramClient, store: Store): Promise<void> {
  const { id: queryId, inline_message_id: inlineMessageId, message, data } = callbackQuery;
  const callback = data ? parseCallback(data) : null;

  if (!callback) {
    await telegram.answerCallbackQuery(queryId, "Something went wrong.", true);
    return;
  }

  if (callback.action === "legacy") {
    if (!inlineMessageId) {
      await telegram.answerCallbackQuery(queryId, "Something went wrong.", true);
      return;
    }
    const eventId = await store.upgradeLegacyEvent(inlineMessageId, callback.organizerId, callback.title, callback.time);
    const event = (await store.getEvent(eventId))!;
    const next = callback.vote === "y" ? { action: "y" as const, eventId, slotId: event.slots[0].id } : { action: "n" as const, eventId };
    await handleSharedButton(next, event, callbackQuery, inlineMessageId, telegram, store);
    return;
  }

  const event = await store.getEvent(callback.eventId);
  if (!event) {
    await telegram.answerCallbackQuery(queryId, GONE_TEXT, true);
    return;
  }

  switch (callback.action) {
    case "pw":
    case "pd":
    case "ph":
    case "pm":
      if (!message) break;
      await handlePickerButton(callback, event, callbackQuery, message, telegram, store);
      return;
    default:
      if (!inlineMessageId) break;
      await handleSharedButton(callback, event, callbackQuery, inlineMessageId, telegram, store);
      return;
  }
  await telegram.answerCallbackQuery(queryId, "Something went wrong.", true);
}

export async function handleUpdate(update: TelegramUpdate, telegram: TelegramClient, store: Store, ai: Ai): Promise<void> {
  if (update.callback_query) {
    await handleCallbackQuery(update.callback_query, telegram, store);
  } else if (update.chosen_inline_result) {
    await handleChosenInlineResult(update.chosen_inline_result, store);
  } else if (update.inline_query) {
    await handleInlineQuery(update.inline_query, telegram, store, ai);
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
      ctx.waitUntil(handleUpdate(update, telegram, store, env.AI));
      return new Response("OK", { status: 200 });
    }

    if (request.method === "GET" && url.pathname === "/") {
      return new Response("Bot is running");
    }

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
