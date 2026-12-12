import { env, SELF } from "cloudflare:test";
import { describe, it, expect, beforeEach } from "vitest";
import {
  Store,
  MAX_SLOTS,
  formatDatetime,
  shortDatetime,
  shortWhen,
  todayDay,
  wallToUtcMs,
  zoneAbbreviation,
  resolveTimeZone,
  isoToCompact,
  isValidEmail,
  parseModelEvent,
  toSlotTimes,
  parseCallback,
  eventMessage,
  eventKeyboard,
  calendarKeyboard,
  googleCalendarUrl,
  joinedNotice,
  dayPickerView,
  hourPickerView,
  minutePickerView,
  calendarView,
  editView,
  zoneView,
  pickerStartDay,
  handleUpdate,
  type EventRecord,
  type Env,
} from "../src/index";
import type { InlineKeyboardButton, MessageEntity, TelegramClient, TelegramUpdate } from "../src/telegram";

const testEnv = env as Env;
const store = new Store(testEnv.DB);

async function clearDb() {
  await testEnv.DB.exec("DELETE FROM slot_votes");
  await testEnv.DB.exec("DELETE FROM time_slots");
  await testEnv.DB.exec("DELETE FROM events");
  await testEnv.DB.exec("DELETE FROM rsvps");
  await testEnv.DB.exec("DELETE FROM users");
}

const SAT_7PM = { start: "20261219T190000", end: "20261219T200000" };
const SUN_8PM = { start: "20261220T200000", end: "20261220T210000" };

// --- DB tests ---

describe("user operations", () => {
  beforeEach(clearDb);

  it("returns null for unknown user", async () => {
    expect(await store.getUser(999)).toBeNull();
  });

  it("sets and gets email", async () => {
    const user = await store.setEmail(1, "a@b.com");
    expect(user.userId).toBe(1);
    expect(user.email).toBe("a@b.com");
    expect((await store.getUser(1))?.email).toBe("a@b.com");
  });

  it("upserts email", async () => {
    await store.setEmail(1, "old@b.com");
    await store.setEmail(1, "new@b.com");
    expect((await store.getUser(1))?.email).toBe("new@b.com");
  });
});

describe("event store", () => {
  beforeEach(clearDb);

  it("creates an event with its times sorted and the organizer in for each", async () => {
    const event = await store.createEvent(10, "Dinner", [SUN_8PM, SAT_7PM]);
    expect(event.title).toBe("Dinner");
    expect(event.organizerId).toBe(10);
    expect(event.inlineMessageId).toBeNull();
    expect(event.timeZone).toBeNull();
    expect(event.slots.map((s) => s.start)).toEqual([SAT_7PM.start, SUN_8PM.start]);
    expect(event.slots.every((s) => s.suggestedBy === null)).toBe(true);
    expect(event.slots.map((s) => s.voters.map((v) => v.userId))).toEqual([[10], [10]]);
  });

  it("keeps the time zone the event was made in", async () => {
    const event = await store.createEvent(10, "Dinner", [SAT_7PM], "America/New_York");
    expect((await store.getEvent(event.id))!.timeZone).toBe("America/New_York");
  });

  it("returns null for an unknown event", async () => {
    expect(await store.getEvent("nope")).toBeNull();
  });

  it("adds a suggested time once", async () => {
    const event = await store.createEvent(10, "Dinner", [SAT_7PM]);
    const first = await store.addSlot(event.id, SUN_8PM, 20);
    const again = await store.addSlot(event.id, SUN_8PM, 30);
    expect(first.added).toBe(true);
    expect(again.added).toBe(false);
    expect(again.slotId).toBe(first.slotId);
    const loaded = (await store.getEvent(event.id))!;
    expect(loaded.slots).toHaveLength(2);
    expect(loaded.slots[1].suggestedBy).toBe(20);
  });

  it("adds and removes votes, with emails", async () => {
    await store.setEmail(20, "b@test.com");
    const event = await store.createEvent(10, "Dinner", [SAT_7PM, SUN_8PM]);
    const [sat, sun] = event.slots;
    await store.addVote(sat.id, 20);
    await store.addVote(sat.id, 20);
    await store.addVote(sun.id, 20);
    let loaded = (await store.getEvent(event.id))!;
    expect(loaded.slots[0].voters).toEqual([
      { userId: 10, email: null },
      { userId: 20, email: "b@test.com" },
    ]);
    await store.removeVote(sat.id, 20);
    loaded = (await store.getEvent(event.id))!;
    expect(loaded.slots[0].voters.map((v) => v.userId)).toEqual([10]);
    expect(loaded.slots[1].voters.map((v) => v.userId)).toEqual([10, 20]);
    await store.removeAllVotes(event.id, 20);
    loaded = (await store.getEvent(event.id))!;
    expect(loaded.slots[1].voters.map((v) => v.userId)).toEqual([10]);
  });

  it("removes a time with its votes, and changes the zone", async () => {
    const event = await store.createEvent(10, "Dinner", [SAT_7PM, SUN_8PM]);
    await store.removeSlot(event.id, event.slots[0].id);
    await store.setTimeZone(event.id, "Europe/London");
    const loaded = (await store.getEvent(event.id))!;
    expect(loaded.slots.map((s) => s.start)).toEqual([SUN_8PM.start]);
    expect(loaded.timeZone).toBe("Europe/London");
    const votes = await testEnv.DB.prepare("SELECT COUNT(*) AS n FROM slot_votes WHERE slot_id = ?").bind(event.slots[0].id).first<{ n: number }>();
    expect(votes?.n).toBe(0);
  });

  it("links the inline message only once", async () => {
    const event = await store.createEvent(10, "Dinner", [SAT_7PM]);
    await store.linkInlineMessage(event.id, "msg1");
    await store.linkInlineMessage(event.id, "msg2");
    expect((await store.getEvent(event.id))!.inlineMessageId).toBe("msg1");
    expect(await store.getEventIdByInlineMessage("msg1")).toBe(event.id);
  });

  it("deletes old unsent drafts with their times and votes", async () => {
    const sent = await store.createEvent(10, "Sent", [SAT_7PM]);
    const draft = await store.createEvent(10, "Draft", [SAT_7PM]);
    const fresh = await store.createEvent(10, "Fresh", [SAT_7PM]);
    await store.linkInlineMessage(sent.id, "msg1");
    await testEnv.DB.prepare("UPDATE events SET created_at = datetime('now', '-31 days') WHERE id IN (?, ?)").bind(sent.id, draft.id).run();
    await store.deleteStaleDrafts();
    expect(await store.getEvent(sent.id)).not.toBeNull();
    expect(await store.getEvent(fresh.id)).not.toBeNull();
    expect(await store.getEvent(draft.id)).toBeNull();
    const orphans = await testEnv.DB.prepare("SELECT COUNT(*) AS n FROM time_slots WHERE event_id = ?").bind(draft.id).first<{ n: number }>();
    expect(orphans?.n).toBe(0);
  });

  it("turns an old message and its RSVPs into an event", async () => {
    await testEnv.DB.exec("INSERT INTO rsvps (inline_message_id, user_id) VALUES ('old1', 10), ('old1', 20), ('other', 30)");
    const id = await store.upgradeLegacyEvent("old1", 10, "Dinner", SAT_7PM);
    expect(await store.upgradeLegacyEvent("old1", 10, "Dinner", SAT_7PM)).toBe(id);
    const event = (await store.getEvent(id))!;
    expect(event.inlineMessageId).toBe("old1");
    expect(event.timeZone).toBeNull();
    expect(event.slots).toHaveLength(1);
    expect(event.slots[0].start).toBe(SAT_7PM.start);
    expect(event.slots[0].voters.map((v) => v.userId).sort()).toEqual([10, 20]);
  });
});

// --- Callback data ---

describe("parseCallback", () => {
  it("parses the event buttons", () => {
    expect(parseCallback("y:abc123:7")).toEqual({ action: "y", eventId: "abc123", slotId: 7 });
    expect(parseCallback("t:abc123:7")).toEqual({ action: "t", eventId: "abc123", slotId: 7 });
    expect(parseCallback("n:abc123")).toEqual({ action: "n", eventId: "abc123" });
    expect(parseCallback("s:abc123")).toEqual({ action: "s", eventId: "abc123" });
    expect(parseCallback("c:abc123")).toEqual({ action: "c", eventId: "abc123" });
    expect(parseCallback("x:abc123")).toEqual({ action: "x", eventId: "abc123" });
  });

  it("parses the picker buttons", () => {
    expect(parseCallback("pw:abc:20261219")).toEqual({ action: "pw", eventId: "abc", day: "20261219" });
    expect(parseCallback("pd:abc:20261219")).toEqual({ action: "pd", eventId: "abc", day: "20261219" });
    expect(parseCallback("ph:abc:20261219:19")).toEqual({ action: "ph", eventId: "abc", day: "20261219", hour: 19 });
    expect(parseCallback("pm:abc:20261219:1930")).toEqual({ action: "pm", eventId: "abc", day: "20261219", hour: 19, minute: 30 });
  });

  it("parses the edit buttons, accepting only real time zones", () => {
    expect(parseCallback("e:abc")).toEqual({ action: "e", eventId: "abc" });
    expect(parseCallback("ez:abc")).toEqual({ action: "ez", eventId: "abc" });
    expect(parseCallback("er:abc:7")).toEqual({ action: "er", eventId: "abc", slotId: 7 });
    expect(parseCallback("zs:abc:America/New_York")).toEqual({ action: "zs", eventId: "abc", timeZone: "America/New_York" });
    expect(parseCallback("zs:abc:-")).toEqual({ action: "zs", eventId: "abc", timeZone: null });
    expect(parseCallback("zs:abc:Mars/Base")).toBeNull();
    expect(parseCallback("zs:abc")).toBeNull();
  });

  it("parses buttons of messages sent before time slots", () => {
    expect(parseCallback("y:A:B:100:200:1")).toEqual({
      action: "legacy",
      vote: "y",
      title: "A:B",
      time: { start: "19700101T000140", end: "19700101T000320" },
      organizerId: 1,
    });
    const old = parseCallback("n:Dinner:1735689600:1735696800:10");
    expect(old).toMatchObject({ action: "legacy", vote: "n", title: "Dinner", organizerId: 10 });
  });

  it("rejects malformed data", () => {
    expect(parseCallback("z:abc")).toBeNull();
    expect(parseCallback("y:abc")).toBeNull();
    expect(parseCallback("t:abc:notanumber")).toBeNull();
    expect(parseCallback("ph:abc:20261219:24")).toBeNull();
    expect(parseCallback("pm:abc:20261219:1260")).toBeNull();
    expect(parseCallback("pd:abc:2026")).toBeNull();
    expect(parseCallback("n:bad id!")).toBeNull();
  });
});

// --- Rendering ---

function makeEvent(
  slots: { start: string; end: string; voters?: [number, string | null][]; suggestedBy?: number }[],
  timeZone: string | null = null,
  title = "Dinner",
): EventRecord {
  return {
    id: "ev1234567X",
    organizerId: 10,
    title,
    inlineMessageId: null,
    timeZone,
    slots: slots.map((s, i) => ({
      id: i + 1,
      start: s.start,
      end: s.end,
      suggestedBy: s.suggestedBy ?? null,
      voters: (s.voters ?? []).map(([userId, email]) => ({ userId, email })),
    })),
  };
}

const NAMES = new Map([
  [10, "Alice"],
  [20, "Bob"],
  [30, "Carol"],
]);

function allButtons(kb: InlineKeyboardButton[][]): InlineKeyboardButton[] {
  return kb.flat();
}

describe("googleCalendarUrl", () => {
  it("keeps times without a zone as written, so they open at that clock time", () => {
    const url = googleCalendarUrl("Dinner", { start: "20250101T190000", end: "20250101T210000" }, [], null);
    expect(url).toContain("text=Dinner");
    expect(url).toContain("dates=20250101T190000/20250101T210000");
    expect(url).not.toContain("add=");
  });

  it("puts times with a zone in UTC, so they open in the reader's own zone", () => {
    const url = googleCalendarUrl("Dinner", { start: "20250101T190000", end: "20250101T210000" }, [], "Europe/Amsterdam");
    expect(url).toContain("dates=20250101T180000Z/20250101T200000Z");
  });

  it("converts summer times and other zones", () => {
    expect(googleCalendarUrl("Dinner", { start: "20260701T190000", end: "20260701T200000" }, [], "Europe/Amsterdam")).toContain(
      "dates=20260701T170000Z/20260701T180000Z"
    );
    expect(googleCalendarUrl("Dinner", SAT_7PM, [], "America/New_York")).toContain("dates=20261220T000000Z/20261220T010000Z");
  });

  it("builds URL with one email", () => {
    const url = googleCalendarUrl("Dinner", SAT_7PM, ["a@b.com"], null);
    expect(url).toContain("add=a%40b.com");
  });

  it("builds URL with multiple emails", () => {
    const url = googleCalendarUrl("Dinner", SAT_7PM, ["a@b.com", "c@d.com"], null);
    expect(decodeURIComponent(url)).toContain("a@b.com,c@d.com");
  });
});

describe("datetime formatting", () => {
  it("formats compact datetime", () => {
    expect(formatDatetime("20250101T190000Z")).toBe("Wednesday the 1st of January 2025 19:00");
  });

  it("handles ordinal suffixes", () => {
    expect(formatDatetime("20250102T100000Z")).toContain("2nd");
    expect(formatDatetime("20250103T100000Z")).toContain("3rd");
    expect(formatDatetime("20250104T100000Z")).toContain("4th");
    expect(formatDatetime("20250121T100000Z")).toContain("21st");
    expect(formatDatetime("20250122T100000Z")).toContain("22nd");
    expect(formatDatetime("20250123T100000Z")).toContain("23rd");
  });

  it("formats a short datetime for buttons", () => {
    expect(shortDatetime("20261219T190000")).toBe("Sat 19 Dec 19:00");
    expect(shortWhen("20261219T190000", null)).toBe("Sat 19 Dec 19:00");
    expect(shortWhen("20261219T190000", "Europe/Amsterdam")).toBe("Sat 19 Dec 19:00 CET");
  });
});

describe("time zones", () => {
  it("finds the moment a wall-clock time happens", () => {
    expect(wallToUtcMs("20261219T190000", "Europe/Amsterdam")).toBe(Date.UTC(2026, 11, 19, 18));
    expect(wallToUtcMs("20260701T190000", "Europe/Amsterdam")).toBe(Date.UTC(2026, 6, 1, 17));
    expect(wallToUtcMs("20261219T190000", "America/New_York")).toBe(Date.UTC(2026, 11, 20, 0));
    expect(wallToUtcMs("20261219T190000", "Asia/Kolkata")).toBe(Date.UTC(2026, 11, 19, 13, 30));
    expect(wallToUtcMs("20261219T190000", "UTC")).toBe(Date.UTC(2026, 11, 19, 19));
  });

  it("moves a time skipped by the spring clock change an hour later", () => {
    // Clocks in Amsterdam go from 02:00 to 03:00 on 29 March 2026.
    expect(wallToUtcMs("20260329T023000", "Europe/Amsterdam")).toBe(Date.UTC(2026, 2, 29, 1, 30));
  });

  it("names the zone the way people write it", () => {
    const winter = Date.UTC(2026, 11, 19, 18);
    const summer = Date.UTC(2026, 6, 1, 17);
    expect(zoneAbbreviation("Europe/Amsterdam", winter)).toBe("CET");
    expect(zoneAbbreviation("Europe/Amsterdam", summer)).toBe("CEST");
    expect(zoneAbbreviation("Europe/London", winter)).toBe("GMT");
    expect(zoneAbbreviation("Europe/London", summer)).toBe("BST");
    expect(zoneAbbreviation("America/New_York", winter)).toBe("EST");
    expect(zoneAbbreviation("Asia/Tokyo", winter)).toBe("GMT+9");
  });

  it("checks the zone the model gives", () => {
    expect(resolveTimeZone("Europe/London")).toBe("Europe/London");
    expect(resolveTimeZone("europe/london")).toBe("Europe/London");
    expect(resolveTimeZone("Mars/Olympus")).toBeNull();
    expect(resolveTimeZone("")).toBeNull();
    expect(resolveTimeZone(null)).toBeNull();
  });

  it("works out today in the event's zone", () => {
    const lateFriday = Date.UTC(2026, 11, 11, 23, 30); // already Saturday in Amsterdam
    expect(todayDay(lateFriday)).toBe("20261211");
    expect(todayDay(lateFriday, "Europe/Amsterdam")).toBe("20261212");
  });
});

describe("event message", () => {
  it("shows a time without a zone as written", () => {
    const { text, entities } = eventMessage(makeEvent([{ ...SAT_7PM }]), NAMES);
    expect(text).toBe("📅 Dinner\nSaturday the 19th of December 2026 19:00 to 20:00\n\nAttendees: No RSVPs yet");
    expect(entities).toBeUndefined();
  });

  it("with a zone, marks the times so Telegram shows them in each reader's zone", () => {
    const { text, entities } = eventMessage(makeEvent([{ ...SAT_7PM }], "Europe/Amsterdam"), NAMES);
    expect(text).toBe("📅 Dinner\nSaturday the 19th of December 2026 19:00 to 20:00 CET\n\nAttendees: No RSVPs yet");
    expect(entities).toEqual([
      { type: "date_time", offset: 10, length: 40, unix_time: Date.UTC(2026, 11, 19, 18) / 1000, date_time_format: "wDt" },
      { type: "date_time", offset: 54, length: 9, unix_time: Date.UTC(2026, 11, 19, 19) / 1000, date_time_format: "t" },
    ]);
    expect(entities!.map((e) => text.slice(e.offset, e.offset + e.length))).toEqual(["Saturday the 19th of December 2026 19:00", "20:00 CET"]);
  });

  it("counts entity offsets in UTF-16 code units", () => {
    const { text, entities } = eventMessage(makeEvent([{ ...SAT_7PM }], "Europe/Amsterdam", "🎉 Party"), NAMES);
    // "📅 🎉 Party\n": both emoji take two code units each.
    expect(entities![0].offset).toBe(12);
    expect(text.slice(12, 12 + entities![0].length)).toBe("Saturday the 19th of December 2026 19:00");
  });

  it("shows the full date of an end on another day", () => {
    const overnight = { start: "20261219T230000", end: "20261220T010000" };
    expect(eventMessage(makeEvent([overnight]), NAMES).text).toContain(
      "Saturday the 19th of December 2026 23:00 to Sunday the 20th of December 2026 01:00\n"
    );
    const { text, entities } = eventMessage(makeEvent([overnight], "Europe/Amsterdam"), NAMES);
    expect(text).toContain("Saturday the 19th of December 2026 23:00 to Sunday the 20th of December 2026 01:00 CET");
    expect(entities!.map((e) => e.date_time_format)).toEqual(["wDt", "wDt"]);
  });

  it("uses the event's own zone", () => {
    const { text, entities } = eventMessage(makeEvent([{ ...SAT_7PM }], "Europe/London"), NAMES);
    expect(text).toContain("19:00 to 20:00 GMT");
    expect(entities![0].unix_time).toBe(Date.UTC(2026, 11, 19, 19) / 1000);
  });

  it("adds the hint at the end", () => {
    expect(eventMessage(makeEvent([{ ...SAT_7PM }]), NAMES, "Pick one.").text).toMatch(/Attendees: No RSVPs yet\n\nPick one\.$/);
  });

  it("shows attendee names, organizer first", () => {
    const msg = eventMessage(makeEvent([{ ...SAT_7PM, voters: [[20, null], [10, null]] }]), NAMES).text;
    expect(msg).toContain("Attendees: Alice, Bob");
    expect(msg).not.toContain("No RSVPs yet");
  });

  it("lists every time with who can make it", () => {
    const event = makeEvent([
      { ...SAT_7PM, voters: [[10, null], [20, null]] },
      { ...SUN_8PM, suggestedBy: 30 },
    ]);
    const msg = eventMessage(event, NAMES).text;
    expect(msg).toContain("Saturday the 19th of December 2026 19:00 to 20:00\n   ✅ Alice, Bob");
    expect(msg).toContain("Sunday the 20th of December 2026 20:00 to 21:00 (suggested by Carol)\n   No one yet");
    expect(msg).toContain("Attendees: Alice, Bob");
  });

  it("marks every time when there are several and a zone", () => {
    const event = makeEvent([{ ...SAT_7PM, voters: [[10, null]] }, { ...SUN_8PM, suggestedBy: 30 }], "Europe/Amsterdam");
    const { text: msg, entities } = eventMessage(event, NAMES);
    expect(msg).toContain("Sunday the 20th of December 2026 20:00 to 21:00 CET (suggested by Carol)\n   No one yet");
    expect(entities).toHaveLength(4);
    expect(entities!.map((e) => msg.slice(e.offset, e.offset + e.length))).toEqual([
      "Saturday the 19th of December 2026 19:00",
      "20:00 CET",
      "Sunday the 20th of December 2026 20:00",
      "21:00 CET",
    ]);
  });
});

describe("event keyboard", () => {
  it("keeps I'm in / I'm out for a single time", () => {
    const kb = eventKeyboard(makeEvent([{ ...SAT_7PM, voters: [[10, "a@b.com"]] }]));
    expect(kb[0].map((b) => b.text)).toEqual(["I'm in", "I'm out"]);
    expect(kb[0][0].callback_data).toBe("y:ev1234567X:1");
    expect(kb[0][1].callback_data).toBe("n:ev1234567X");
    expect(kb[1]).toEqual([
      { text: "Suggest another time", callback_data: "s:ev1234567X" },
      { text: "Edit", callback_data: "e:ev1234567X" },
    ]);
    expect(kb[2][0].text).toBe("Save to Google Calendar");
    expect(kb[2][0].url).toContain("add=a%40b.com");
    expect(kb[2][1]).toEqual({ text: "Set your email", url: "https://t.me/tinyinvitebot?start=set_email" });
  });

  it("has one toggle button per time when there are several", () => {
    const kb = eventKeyboard(makeEvent([{ ...SAT_7PM, voters: [[10, null], [20, null]] }, { ...SUN_8PM }]));
    expect(kb[0]).toEqual([{ text: "Sat 19 Dec 19:00 (2 in)", callback_data: "t:ev1234567X:1" }]);
    expect(kb[1]).toEqual([{ text: "Sun 20 Dec 20:00", callback_data: "t:ev1234567X:2" }]);
    expect(kb[2].map((b) => b.text)).toEqual(["I'm out", "Suggest a time", "Edit"]);
    expect(kb[3][0]).toEqual({ text: "Save to Google Calendar", callback_data: "c:ev1234567X" });
  });

  it("names the zone on the time buttons when there is one", () => {
    const kb = eventKeyboard(makeEvent([{ ...SAT_7PM, voters: [[10, null]] }, { ...SUN_8PM }], "Europe/Amsterdam"));
    expect(kb[0][0].text).toBe("Sat 19 Dec 19:00 CET (1 in)");
    expect(kb[1][0].text).toBe("Sun 20 Dec 20:00 CET");
  });

  it("hides Suggest when the event is full", () => {
    const slots = Array.from({ length: MAX_SLOTS }, (_, i) => ({ start: `202612${10 + i}T190000`, end: `202612${10 + i}T200000` }));
    const texts = allButtons(eventKeyboard(makeEvent(slots))).map((b) => b.text);
    expect(texts).not.toContain("Suggest a time");
  });

  it("keeps every callback within Telegram's 64 bytes", () => {
    const event = makeEvent([{ ...SAT_7PM }, { ...SUN_8PM }]);
    event.slots[1].id = 2_147_483_647;
    const views = [
      eventKeyboard(event),
      dayPickerView(event, "20261219").keyboard,
      hourPickerView(event, "20261219").keyboard,
      minutePickerView(event, "20261219", 23).keyboard,
      editView(event).keyboard,
      zoneView(event).keyboard,
    ];
    for (const b of views.flatMap(allButtons)) {
      if (b.callback_data) expect(new TextEncoder().encode(b.callback_data).length).toBeLessThanOrEqual(64);
    }
  });
});

describe("calendar picker", () => {
  it("links each time with the emails of the people in for it", () => {
    const kb = calendarKeyboard(makeEvent([{ ...SAT_7PM, voters: [[10, "a@b.com"], [20, null]] }, { ...SUN_8PM, voters: [[30, "c@d.com"]] }]));
    expect(kb).toHaveLength(2);
    expect(kb[0][0].text).toBe("📅 Sat 19 Dec 19:00 (2 in)");
    expect(kb[0][0].url).toContain("dates=20261219T190000/20261219T200000");
    expect(kb[0][0].url).toContain("add=a%40b.com");
    expect(kb[1][0].url).toContain("dates=20261220T200000/20261220T210000");
    expect(kb[1][0].url).toContain("add=c%40d.com");
    expect(kb[1][0].url).not.toContain("a%40b.com");
  });

  it("shows the calendar links on the message with a way back", () => {
    const view = calendarView(makeEvent([{ ...SAT_7PM }, { ...SUN_8PM }]));
    expect(view.keyboard).toHaveLength(3);
    expect(view.keyboard[2]).toEqual([{ text: "◀ Back", callback_data: "x:ev1234567X" }]);
  });
});

describe("edit views", () => {
  it("offers each time to remove, adding a time, the zone and Done", () => {
    const view = editView(makeEvent([{ ...SAT_7PM }, { ...SUN_8PM }], "Europe/London"));
    expect(view.keyboard).toEqual([
      [{ text: "✕ Sat 19 Dec 19:00 GMT", callback_data: "er:ev1234567X:1" }],
      [{ text: "✕ Sun 20 Dec 20:00 GMT", callback_data: "er:ev1234567X:2" }],
      [
        { text: "Add a time", callback_data: "s:ev1234567X" },
        { text: "Time zone: London (GMT)", callback_data: "ez:ev1234567X" },
      ],
      [{ text: "◀ Done", callback_data: "x:ev1234567X" }],
    ]);
    expect(editView(makeEvent([{ ...SAT_7PM }])).keyboard[1][1].text).toBe("Time zone: none");
  });

  it("lists the zones two per row and marks the current one", () => {
    const view = zoneView(makeEvent([{ ...SAT_7PM }], "America/New_York"));
    expect(view.keyboard[0]).toEqual([
      { text: "No zone", callback_data: "zs:ev1234567X:-" },
      { text: "London (GMT)", callback_data: "zs:ev1234567X:Europe/London" },
    ]);
    expect(view.keyboard.flat().filter((b) => b.text.startsWith("✓ ")).map((b) => b.text)).toEqual(["✓ New York (EST)"]);
    expect(view.keyboard.at(-1)).toEqual([{ text: "◀ Back", callback_data: "e:ev1234567X" }]);
    expect(view.hint).toBe("🌐 Pick the time zone for these times. 19:00 stays 19:00, in the zone you pick.");
    expect(zoneView(makeEvent([{ ...SAT_7PM }])).keyboard[0][0].text).toBe("✓ No zone");
  });
});

describe("joined notice", () => {
  it("names the attendee and the event", () => {
    const event = makeEvent([{ ...SAT_7PM }]);
    expect(joinedNotice(event, event.slots[0], "Alice")).toBe('Alice has joined your event "Dinner". Send it out if you\'re done.');
  });

  it("names the time when there are several", () => {
    const event = makeEvent([{ ...SAT_7PM }, { ...SUN_8PM }]);
    expect(joinedNotice(event, event.slots[1], "Bob")).toBe('Bob is in for Sun 20 Dec 20:00 at your event "Dinner". Send it out if you\'re done.');
  });
});

describe("time picker", () => {
  const now = Date.UTC(2026, 11, 11, 12); // Friday 11 December 2026
  const event = makeEvent([{ ...SAT_7PM }]);

  it("starts three days before the event, not before today", () => {
    expect(pickerStartDay(event, undefined, now)).toBe("20261216");
    expect(pickerStartDay(makeEvent([{ start: "20261212T100000", end: "20261212T110000" }]), undefined, now)).toBe("20261211");
  });

  it("shows seven days and marks the ones that already have a time", () => {
    const view = dayPickerView(event, "20261216", now);
    const days = [...view.keyboard[0], ...view.keyboard[1]];
    expect(days.map((b) => b.text)).toEqual(["Wed 16", "Thu 17", "Fri 18", "Sat 19 •", "Sun 20", "Mon 21", "Tue 22"]);
    expect(days[3].callback_data).toBe("pd:ev1234567X:20261219");
    expect(view.keyboard[2].map((b) => b.callback_data)).toEqual(["pw:ev1234567X:20261211", "pw:ev1234567X:20261223"]);
    expect(view.keyboard[3]).toEqual([{ text: "✕ Cancel", callback_data: "x:ev1234567X" }]);
    expect(view.hint).toBe("🕒 New time: pick a day (Wed 16 Dec to Tue 22 Dec). Days with a • already have a time.");
  });

  it("counts today in Amsterdam, or in the event's zone when it has one", () => {
    const lateFriday = Date.UTC(2026, 11, 11, 23, 30); // already Saturday in Amsterdam, still Friday in New York
    expect(dayPickerView(event, "20261201", lateFriday).keyboard[0][0].callback_data).toBe("pd:ev1234567X:20261212");
    const newYork = makeEvent([{ ...SAT_7PM }], "America/New_York");
    expect(dayPickerView(newYork, "20261201", lateFriday).keyboard[0][0].callback_data).toBe("pd:ev1234567X:20261211");
  });

  it("does not go back before today", () => {
    const view = dayPickerView(event, "20261201", now);
    expect(view.keyboard[0][0].callback_data).toBe("pd:ev1234567X:20261211");
    expect(view.keyboard[2].map((b) => b.text)).toEqual(["Later ▶"]);
  });

  it("offers every hour, then quarter hours", () => {
    const hours = hourPickerView(event, "20261220", now);
    expect(hours.keyboard.slice(0, -1).flat()).toHaveLength(24);
    expect(hours.keyboard[4][3]).toEqual({ text: "19:00", callback_data: "ph:ev1234567X:20261220:19" });
    expect(hours.hint).toBe("🕒 New time on Sunday the 20th of December 2026: pick the hour.");
    expect(hours.keyboard.at(-1)!.map((b) => b.text)).toEqual(["◀ Other day", "✕ Cancel"]);
    const minutes = minutePickerView(event, "20261220", 19);
    expect(minutes.hint).toBe("🕒 New time on Sunday the 20th of December 2026: pick the minutes.");
    const zoned = makeEvent([{ ...SAT_7PM }], "Europe/Amsterdam");
    expect(hourPickerView(zoned, "20261220", now).hint).toBe("🕒 New time on Sunday the 20th of December 2026: pick the hour (CET).");
    expect(minutePickerView(zoned, "20261220", 19).hint).toBe("🕒 New time on Sunday the 20th of December 2026: pick the minutes (CET).");
    expect(minutes.keyboard[0].map((b) => b.callback_data)).toEqual([
      "pm:ev1234567X:20261220:1900",
      "pm:ev1234567X:20261220:1915",
      "pm:ev1234567X:20261220:1930",
      "pm:ev1234567X:20261220:1945",
    ]);
  });
});

describe("isValidEmail", () => {
  it("accepts a normal address", () => {
    expect(isValidEmail("a@b.com")).toBe(true);
  });

  it("rejects missing @ or domain", () => {
    expect(isValidEmail("not-an-email")).toBe(false);
    expect(isValidEmail("a@b")).toBe(false);
  });

  it("rejects whitespace", () => {
    expect(isValidEmail("a b@c.com")).toBe(false);
    expect(isValidEmail("")).toBe(false);
  });
});

// --- Model output parsing ---

describe("isoToCompact", () => {
  it("converts an ISO local datetime to compact", () => {
    expect(isoToCompact("2026-06-16T15:00:00")).toBe("20260616T150000");
  });

  it("defaults seconds to 00 when omitted", () => {
    expect(isoToCompact("2026-06-16T15:00")).toBe("20260616T150000");
  });

  it("tolerates surrounding whitespace", () => {
    expect(isoToCompact("  2026-12-25T09:30:00  ")).toBe("20261225T093000");
  });

  it("throws on an unparseable value", () => {
    expect(() => isoToCompact("not a date")).toThrow();
  });
});

describe("parseModelEvent", () => {
  it("reads several times", () => {
    const parsed = parseModelEvent(
      '{"title":"Drinks","times":[{"start":"2026-12-18T18:00:00","end":"2026-12-18T19:00:00"},{"start":"2026-12-18T19:00:00"}]}'
    );
    expect(parsed.title).toBe("Drinks");
    expect(parsed.times).toEqual([
      { start: "2026-12-18T18:00:00", end: "2026-12-18T19:00:00" },
      { start: "2026-12-18T19:00:00", end: "" },
    ]);
  });

  it("still reads a single top-level start and end", () => {
    const parsed = parseModelEvent('{"title":"Lunch","start":"2026-06-16T12:00:00","end":"2026-06-16T13:00:00"}');
    expect(parsed.title).toBe("Lunch");
    expect(parsed.times).toEqual([{ start: "2026-06-16T12:00:00", end: "2026-06-16T13:00:00" }]);
    expect(parsed.timeZone).toBeNull();
  });

  it("reads the time zone when the text names one", () => {
    const parsed = parseModelEvent('{"title":"Call","time_zone":"Europe/London","times":[{"start":"2026-06-16T12:00:00"}]}');
    expect(parsed.timeZone).toBe("Europe/London");
    expect(parseModelEvent('{"title":"Call","time_zone":null,"times":[{"start":"2026-06-16T12:00:00"}]}').timeZone).toBeNull();
  });

  it("ignores reasoning and prose around the JSON", () => {
    const raw = '<think>the user means tomorrow noon</think>\nHere you go:\n{"title":"Climb","times":[{"start":"2026-06-17T12:00:00","end":"2026-06-17T13:00:00"}]}';
    const parsed = parseModelEvent(raw);
    expect(parsed.title).toBe("Climb");
    expect(parsed.times[0].start).toBe("2026-06-17T12:00:00");
  });

  it("throws when no start is present", () => {
    expect(() => parseModelEvent('{"title":"x"}')).toThrow();
    expect(() => parseModelEvent('{"title":"x","times":[]}')).toThrow();
  });
});

describe("toSlotTimes", () => {
  it("sorts, removes duplicates and fills missing ends", () => {
    expect(
      toSlotTimes([
        { start: "2026-12-18T19:00:00", end: "" },
        { start: "2026-12-18T18:00:00", end: "2026-12-18T20:00:00" },
        { start: "2026-12-18T19:00:00", end: "2026-12-18T22:00:00" },
        { start: "garbage", end: "" },
      ])
    ).toEqual([
      { start: "20261218T180000", end: "20261218T200000" },
      { start: "20261218T190000", end: "20261218T200000" },
    ]);
  });

  it("fixes an end that is not after the start", () => {
    expect(toSlotTimes([{ start: "2026-12-18T19:00:00", end: "2026-12-18T18:00:00" }])).toEqual([
      { start: "20261218T190000", end: "20261218T200000" },
    ]);
  });

  it("throws when nothing is usable", () => {
    expect(() => toSlotTimes([{ start: "nope", end: "" }])).toThrow();
  });
});

// --- Flows through handleUpdate, with a fake Telegram and a fake AI ---

type Call = { method: string; args: any[] };

function fakeTelegram() {
  const calls: Call[] = [];
  const record =
    (method: string) =>
    async (...args: any[]) => {
      calls.push({ method, args });
    };
  const telegram = {
    calls,
    sendMessage: record("sendMessage"),
    answerInlineQuery: record("answerInlineQuery"),
    answerCallbackQuery: record("answerCallbackQuery"),
    editMessageText: record("editMessageText"),
    getChat: async (id: number) => ({ id, type: "private", first_name: NAMES.get(id) ?? `User${id}` }),
    of(method: string) {
      return calls.filter((c) => c.method === method);
    },
    last(method: string) {
      return this.of(method).at(-1);
    },
  };
  return telegram;
}

function fakeAi(json: object): Ai {
  return { run: async () => ({ choices: [{ message: { content: JSON.stringify(json) } }] }) } as unknown as Ai;
}

const noAi = fakeAi({});
const alice = { id: 10, is_bot: false, first_name: "Alice" };
const bob = { id: 20, is_bot: false, first_name: "Bob" };
const carol = { id: 30, is_bot: false, first_name: "Carol" };

const texts = (kb: InlineKeyboardButton[][]) => kb.map((row) => row.map((b) => b.text));

describe("flows", () => {
  let tg: ReturnType<typeof fakeTelegram>;
  const send = (update: Omit<TelegramUpdate, "update_id">, ai = noAi) =>
    handleUpdate({ update_id: 1, ...update }, tg as unknown as TelegramClient, store, ai);
  const tap = (from: typeof alice, data: string, inline_message_id = "shared1") =>
    send({ callback_query: { id: "cb", from, inline_message_id, data } });
  const lastEdit = () => {
    const [inlineMessageId, text, markup, entities] = tg.last("editMessageText")!.args;
    return { inlineMessageId, text: text as string, keyboard: markup.inline_keyboard as InlineKeyboardButton[][], entities: entities as MessageEntity[] | undefined };
  };

  async function createViaInline(times: { start: string; end: string }[], timeZone: string | null = null) {
    await send(
      { inline_query: { id: "q1", from: alice, query: "dinner sat 7 or sun 8", offset: "" } },
      fakeAi({ title: "Dinner", times, time_zone: timeZone }),
    );
    const result = tg.last("answerInlineQuery")!.args[1][0];
    await send({ chosen_inline_result: { result_id: result.id, from: alice, inline_message_id: "shared1", query: "" } });
    tg.calls.length = 0;
    return (await store.getEvent(result.id))!;
  }

  beforeEach(async () => {
    await clearDb();
    tg = fakeTelegram();
    await store.setEmail(10, "alice@test.com");
    await store.setEmail(20, "bob@test.com");
  });

  it("creates an event with every time the text offers", async () => {
    await send(
      { inline_query: { id: "q1", from: alice, query: "dinner sat 7 or sun 8", offset: "" } },
      fakeAi({
        title: "Dinner",
        times: [
          { start: "2026-12-19T19:00:00", end: "2026-12-19T20:00:00" },
          { start: "2026-12-20T20:00:00", end: "2026-12-20T21:00:00" },
        ],
      }),
    );
    const result = tg.last("answerInlineQuery")!.args[1][0];
    expect(result.description).toBe("Sat 19 Dec 19:00 or Sun 20 Dec 20:00");
    expect(result.input_message_content.message_text).toContain("Which times work?");
    expect(result.input_message_content.entities).toBeUndefined();
    expect(result.reply_markup.inline_keyboard[0][0]).toEqual({ text: "Sat 19 Dec 19:00 (1 in)", callback_data: expect.stringMatching(/^t:/) });

    const event = (await store.getEvent(result.id))!;
    expect(event.slots).toHaveLength(2);
    expect(event.timeZone).toBeNull();
    await send({ chosen_inline_result: { result_id: result.id, from: alice, inline_message_id: "shared1", query: "" } });
    expect((await store.getEvent(result.id))!.inlineMessageId).toBe("shared1");
  });

  it("toggles a time on and off and tells the organizer", async () => {
    const event = await createViaInline([
      { start: "2026-12-19T19:00:00", end: "2026-12-19T20:00:00" },
      { start: "2026-12-20T20:00:00", end: "2026-12-20T21:00:00" },
    ]);
    const sun = event.slots[1];

    await tap(bob, `t:${event.id}:${sun.id}`);
    expect(tg.last("answerCallbackQuery")!.args[1]).toBe("You're in for Sun 20 Dec 20:00!");
    const edit = lastEdit();
    expect(edit.inlineMessageId).toBe("shared1");
    expect(edit.text).toContain("Sunday the 20th of December 2026 20:00 to 21:00\n   ✅ Alice, Bob");
    expect(edit.entities).toBeUndefined();
    const notice = tg.last("sendMessage")!;
    expect(notice.args[0]).toBe(10);
    expect(notice.args[1]).toBe('Bob is in for Sun 20 Dec 20:00 at your event "Dinner". Send it out if you\'re done.');
    expect(notice.args[2].inline_keyboard[1][0].url).toContain("bob%40test.com");

    tg.calls.length = 0;
    await tap(bob, `t:${event.id}:${sun.id}`);
    expect(tg.last("answerCallbackQuery")!.args[1]).toBe("You're out for Sun 20 Dec 20:00");
    expect(tg.of("sendMessage")).toHaveLength(0);
    expect((await store.getEvent(event.id))!.slots[1].voters.map((v) => v.userId)).toEqual([10]);
  });

  it("asks for an email before counting someone in", async () => {
    const event = await createViaInline([{ start: "2026-12-19T19:00:00", end: "2026-12-19T20:00:00" }]);
    await tap(carol, `y:${event.id}:${event.slots[0].id}`);
    expect(tg.last("answerCallbackQuery")!.args).toEqual(["cb", 'Please set your email first! Tap "Set email" below to DM me.', true]);
    expect((await store.getEvent(event.id))!.slots[0].voters).toHaveLength(1);
  });

  it("takes someone out of every time with I'm out", async () => {
    const event = await createViaInline([
      { start: "2026-12-19T19:00:00", end: "2026-12-19T20:00:00" },
      { start: "2026-12-20T20:00:00", end: "2026-12-20T21:00:00" },
    ]);
    await tap(bob, `t:${event.id}:${event.slots[0].id}`);
    await tap(bob, `t:${event.id}:${event.slots[1].id}`);
    await tap(bob, `n:${event.id}`);
    expect(tg.last("answerCallbackQuery")!.args[1]).toBe("You're out");
    const loaded = (await store.getEvent(event.id))!;
    expect(loaded.slots.map((s) => s.voters.map((v) => v.userId))).toEqual([[10], [10]]);
  });

  it("suggests a new time with a picker on the message itself", async () => {
    const event = await createViaInline([{ start: "2026-12-19T19:00:00", end: "2026-12-19T21:00:00" }]);

    await tap(bob, `s:${event.id}`);
    let edit = lastEdit();
    expect(edit.inlineMessageId).toBe("shared1");
    expect(edit.text).toMatch(/^📅 Dinner\n/);
    expect(edit.text).toContain("🕒 New time: pick a day");
    expect(edit.keyboard[0][0].callback_data).toMatch(new RegExp(`^pd:${event.id}:\\d{8}$`));
    expect(edit.keyboard.at(-1)).toEqual([{ text: "✕ Cancel", callback_data: `x:${event.id}` }]);
    expect(tg.last("answerCallbackQuery")!.args[1]).toBeUndefined(); // answered, with no pop-up

    await tap(bob, `pd:${event.id}:20261220`);
    expect(lastEdit().text).toContain("🕒 New time on Sunday the 20th of December 2026: pick the hour.");

    await tap(bob, `ph:${event.id}:20261220:18`);
    expect(texts(lastEdit().keyboard)[0]).toEqual(["18:00", "18:15", "18:30", "18:45"]);

    tg.calls.length = 0;
    await tap(bob, `pm:${event.id}:20261220:1830`);
    const loaded = (await store.getEvent(event.id))!;
    expect(loaded.slots).toHaveLength(2);
    // Same length as the first time (two hours), suggested by Bob, and Bob is in for it.
    expect(loaded.slots[1]).toMatchObject({ start: "20261220T183000", end: "20261220T203000", suggestedBy: 20 });
    expect(loaded.slots[1].voters.map((v) => v.userId)).toEqual([20]);

    expect(tg.last("answerCallbackQuery")!.args[1]).toBe("Added Sun 20 Dec 18:30, you're in for it!");
    edit = lastEdit();
    expect(edit.text).toContain("(suggested by Bob)");
    expect(edit.text).not.toContain("🕒");
    expect(edit.keyboard[1][0].text).toBe("Sun 20 Dec 18:30 (1 in)");
    expect(tg.of("sendMessage")).toHaveLength(0);
  });

  it("puts the usual buttons back on Cancel", async () => {
    const event = await createViaInline([{ start: "2026-12-19T19:00:00", end: "2026-12-19T20:00:00" }]);
    await tap(bob, `s:${event.id}`);
    await tap(bob, `x:${event.id}`);
    const edit = lastEdit();
    expect(edit.text).not.toContain("🕒");
    expect(texts(edit.keyboard)[0]).toEqual(["I'm in", "I'm out"]);
    expect((await store.getEvent(event.id))!.slots).toHaveLength(1);
  });

  it("adds a suggestion without counting in someone who has no email", async () => {
    const event = await createViaInline([{ start: "2026-12-19T19:00:00", end: "2026-12-19T20:00:00" }]);
    await tap(carol, `pm:${event.id}:20261219:2000`);
    const loaded = (await store.getEvent(event.id))!;
    expect(loaded.slots[1].voters).toEqual([]);
    expect(tg.last("answerCallbackQuery")!.args).toEqual(["cb", "Added Sat 19 Dec 20:00. Set your email to join it.", true]);
  });

  it("counts you in when the suggested time is already there", async () => {
    const event = await createViaInline([{ start: "2026-12-19T19:00:00", end: "2026-12-19T20:00:00" }]);
    await tap(bob, `pm:${event.id}:20261219:1900`);
    const loaded = (await store.getEvent(event.id))!;
    expect(loaded.slots).toHaveLength(1);
    expect(loaded.slots[0].voters.map((v) => v.userId)).toEqual([10, 20]);
    expect(tg.last("answerCallbackQuery")!.args[1]).toBe("You're in for Sat 19 Dec 19:00!");
  });

  it("refuses more than the maximum number of times", async () => {
    const times = Array.from({ length: MAX_SLOTS }, (_, i) => ({ start: `2026-12-${10 + i}T19:00:00`, end: `2026-12-${10 + i}T20:00:00` }));
    const event = await createViaInline(times);
    await tap(bob, `s:${event.id}`);
    expect(tg.last("answerCallbackQuery")!.args).toEqual(["cb", `This event already has ${MAX_SLOTS} times, the most it can have.`, true]);
    await tap(bob, `pm:${event.id}:20261230:1900`);
    expect((await store.getEvent(event.id))!.slots).toHaveLength(MAX_SLOTS);
  });

  it("shows one calendar link per time on the message", async () => {
    const event = await createViaInline([
      { start: "2026-12-19T19:00:00", end: "2026-12-19T20:00:00" },
      { start: "2026-12-20T20:00:00", end: "2026-12-20T21:00:00" },
    ]);
    await tap(bob, `t:${event.id}:${event.slots[1].id}`);
    tg.calls.length = 0;

    await tap(alice, `c:${event.id}`);
    const edit = lastEdit();
    expect(edit.text).toContain("📅 Pick the time to save.");
    const [sat, sun, back] = edit.keyboard.map((row) => row[0]);
    expect(sat.url).toContain("dates=20261219T190000/20261219T200000");
    expect(sat.url).not.toContain("bob");
    expect(sun.text).toBe("📅 Sun 20 Dec 20:00 (2 in)");
    expect(decodeURIComponent(sun.url!)).toContain("add=alice@test.com,bob@test.com");
    expect(back).toEqual({ text: "◀ Back", callback_data: `x:${event.id}` });
  });

  it("keeps the time zone named in the text", async () => {
    const event = await createViaInline(
      [
        { start: "2026-12-19T19:00:00", end: "2026-12-19T20:00:00" },
        { start: "2026-12-20T20:00:00", end: "2026-12-20T21:00:00" },
      ],
      "Europe/London",
    );
    expect(event.timeZone).toBe("Europe/London");
    await tap(bob, `t:${event.id}:${event.slots[0].id}`);
    expect(tg.last("answerCallbackQuery")!.args[1]).toBe("You're in for Sat 19 Dec 19:00 GMT!");
    const edit = lastEdit();
    expect(edit.text).toContain("19:00 to 20:00 GMT");
    expect(edit.entities![0].unix_time).toBe(Date.UTC(2026, 11, 19, 19) / 1000);

    await tap(alice, `c:${event.id}`);
    expect(lastEdit().keyboard[0][0].url).toContain("dates=20261219T190000Z/20261219T200000Z");
  });

  it("keeps times as written when the model names a zone that doesn't exist", async () => {
    const event = await createViaInline([{ start: "2026-12-19T19:00:00", end: "2026-12-19T20:00:00" }], "Middle/Earth");
    expect(event.timeZone).toBeNull();
  });

  it("lets only the organizer edit", async () => {
    const event = await createViaInline([
      { start: "2026-12-19T19:00:00", end: "2026-12-19T20:00:00" },
      { start: "2026-12-20T20:00:00", end: "2026-12-20T21:00:00" },
    ]);
    for (const data of [`e:${event.id}`, `er:${event.id}:${event.slots[0].id}`, `zs:${event.id}:Asia/Tokyo`]) {
      await tap(bob, data);
      expect(tg.last("answerCallbackQuery")!.args).toEqual(["cb", "Only Alice can edit this event.", true]);
    }
    expect(tg.of("editMessageText")).toHaveLength(0);
    const loaded = (await store.getEvent(event.id))!;
    expect(loaded.slots).toHaveLength(2);
    expect(loaded.timeZone).toBeNull();
  });

  it("lets the organizer remove a time, with its votes, but not the last one", async () => {
    const event = await createViaInline([
      { start: "2026-12-19T19:00:00", end: "2026-12-19T20:00:00" },
      { start: "2026-12-20T20:00:00", end: "2026-12-20T21:00:00" },
    ]);
    const [sat, sun] = event.slots;
    await tap(bob, `t:${event.id}:${sat.id}`);

    await tap(alice, `e:${event.id}`);
    expect(lastEdit().text).toContain("✏️ Editing.");
    await tap(alice, `er:${event.id}:${sat.id}`);
    expect(tg.last("answerCallbackQuery")!.args[1]).toBe("Removed Sat 19 Dec 19:00");
    const loaded = (await store.getEvent(event.id))!;
    expect(loaded.slots.map((s) => s.id)).toEqual([sun.id]);
    expect(lastEdit().text).toContain("Attendees: Alice\n\n✏️ Editing.");
    expect(texts(lastEdit().keyboard)[0]).toEqual(["✕ Sun 20 Dec 20:00"]);

    await tap(alice, `er:${event.id}:${sun.id}`);
    expect(tg.last("answerCallbackQuery")!.args).toEqual(["cb", "An event needs at least one time. Add the new time first, then remove this one.", true]);
    expect((await store.getEvent(event.id))!.slots).toHaveLength(1);

    await tap(alice, `x:${event.id}`);
    expect(texts(lastEdit().keyboard)[0]).toEqual(["I'm in", "I'm out"]);
  });

  it("lets the organizer change the time zone, keeping the clock times", async () => {
    const event = await createViaInline([{ start: "2026-12-19T19:00:00", end: "2026-12-19T20:00:00" }]);
    await tap(alice, `ez:${event.id}`);
    expect(lastEdit().text).toContain("🌐 Pick the time zone");

    await tap(alice, `zs:${event.id}:America/New_York`);
    expect(tg.last("answerCallbackQuery")!.args[1]).toBe("Times are now in New York (EST).");
    let loaded = (await store.getEvent(event.id))!;
    expect(loaded.timeZone).toBe("America/New_York");
    expect(loaded.slots[0].start).toBe("20261219T190000");
    let edit = lastEdit();
    expect(edit.text).toContain("19:00 to 20:00 EST");
    expect(edit.entities![0].unix_time).toBe(Date.UTC(2026, 11, 20, 0) / 1000);
    expect(texts(edit.keyboard)[1]).toEqual(["Add a time", "Time zone: New York (EST)"]);

    await tap(alice, `zs:${event.id}:-`);
    expect(tg.last("answerCallbackQuery")!.args[1]).toBe("Times now have no zone.");
    loaded = (await store.getEvent(event.id))!;
    expect(loaded.timeZone).toBeNull();
    edit = lastEdit();
    expect(edit.entities).toBeUndefined();
  });

  it("upgrades a message sent before time slots on the first tap", async () => {
    await testEnv.DB.exec("INSERT INTO rsvps (inline_message_id, user_id) VALUES ('old1', 10)");
    await tap(bob, "y:Dinner:1735689600:1735696800:10", "old1");
    const id = (await store.getEventIdByInlineMessage("old1"))!;
    const event = (await store.getEvent(id))!;
    expect(event.title).toBe("Dinner");
    expect(event.slots[0]).toMatchObject({ start: "20250101T000000", end: "20250101T020000" });
    expect(event.slots[0].voters.map((v) => v.userId)).toEqual([10, 20]);
    const edit = lastEdit();
    expect(edit.inlineMessageId).toBe("old1");
    expect(edit.text).toContain("Attendees: Alice, Bob");
    expect(edit.keyboard[0][0].callback_data).toBe(`y:${id}:${event.slots[0].id}`);
    expect(tg.last("answerCallbackQuery")!.args[1]).toBe("You're in!");
  });

  it("answers a tap on a deleted event", async () => {
    await tap(bob, "t:gone123:1");
    expect(tg.last("answerCallbackQuery")!.args).toEqual(["cb", "I can't find that event anymore.", true]);
  });
});

// --- HTTP endpoint tests ---

describe("webhook routing", () => {
  it("returns 200 for callback_query", async () => {
    const res = await SELF.fetch("http://localhost/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        update_id: 1,
        callback_query: {
          id: "cb1",
          from: { id: 10, is_bot: false, first_name: "Test" },
          inline_message_id: "msg1",
          data: "y:Dinner:1735689600:1735696800:10",
        },
      }),
    });
    expect(res.status).toBe(200);
  });

  it("returns 200 for inline_query update", async () => {
    const res = await SELF.fetch("http://localhost/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        update_id: 2,
        inline_query: { id: "q1", from: { id: 123, is_bot: false, first_name: "Test" }, query: "", offset: "" },
      }),
    });
    expect(res.status).toBe(200);
  });

  it("returns 200 for message update", async () => {
    const res = await SELF.fetch("http://localhost/webhook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        update_id: 3,
        message: {
          message_id: 1,
          from: { id: 123, is_bot: false, first_name: "Test" },
          chat: { id: 123, type: "private" },
          date: 1234567890,
          text: "/start",
        },
      }),
    });
    expect(res.status).toBe(200);
  });

  it("returns 404 for unknown paths", async () => {
    const res = await SELF.fetch("http://localhost/unknown");
    expect(res.status).toBe(404);
  });

  it("returns health check on GET /", async () => {
    const res = await SELF.fetch("http://localhost/");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("Bot is running");
  });
});
