// End-to-end tests: every test sends real HTTP requests into the worker. Telegram, the AI model and
// WorldTimeBuddy are fakes. The fake Telegram keeps each group message as people see it, so tests tap
// buttons by their label, and it refuses what real Telegram refuses.

import { env, fetchMock, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import worker, { type Env } from "../src/index";

const ORIGIN = "https://bot.example.dev";

interface Person {
  id: number;
  is_bot: false;
  first_name: string;
}

const alice: Person = { id: 10, is_bot: false, first_name: "Alice" };
const bob: Person = { id: 20, is_bot: false, first_name: "Bob" };
const PEOPLE = [alice, bob];

interface Button {
  text: string;
  url?: string;
  callback_data?: string;
}

interface Entity {
  type: string;
  offset: number;
  length: number;
  unix_time: number;
  date_time_format?: string;
}

// A message in the group, as everyone in it sees it.
class GroupMessage {
  constructor(
    public id: string,
    public text: string,
    public entities: Entity[] | undefined,
    public keyboard: Button[][],
  ) {}

  get labels(): string[][] {
    return this.keyboard.map((row) => row.map((b) => b.text));
  }

  // The text each date entity covers.
  get marked(): string[] {
    return (this.entities ?? []).map((e) => this.text.slice(e.offset, e.offset + e.length));
  }

  button(label: string): Button {
    const button = this.keyboard.flat().find((b) => b.text === label);
    if (!button) throw new Error(`No "${label}" button in ${JSON.stringify(this.labels)}`);
    return button;
  }
}

// Stands in for the Bot API. Records every call and refuses what real Telegram refuses.
class FakeTelegram {
  calls: { method: string; body: any }[] = [];
  refused: string[] = [];
  messages = new Map<string, GroupMessage>();

  answer(method: string, body: any): object {
    const problem = this.problem(body);
    if (problem) {
      this.refused.push(`${method}: ${problem}`);
      return { ok: false, description: `Bad Request: ${problem}` };
    }
    this.calls.push({ method, body });
    const message = body.inline_message_id ? this.messages.get(body.inline_message_id) : undefined;
    if (method === "editMessageText" && message) {
      message.text = body.text;
      message.entities = body.entities;
      message.keyboard = body.reply_markup?.inline_keyboard ?? [];
    }
    if (method === "getChat") {
      const person = PEOPLE.find((p) => p.id === body.chat_id);
      return { ok: true, result: { id: body.chat_id, type: "private", first_name: person?.first_name } };
    }
    return { ok: true, result: true };
  }

  private problem(body: any): string | null {
    const contents = [body, ...(body.results ?? []).map((r: any) => ({ ...r.input_message_content, reply_markup: r.reply_markup }))];
    for (const content of contents) {
      const text: string = content.text ?? content.message_text ?? "";
      if (text.length > 4096) return "MESSAGE_TOO_LONG";
      for (const e of content.entities ?? []) {
        if (e.type === "date_time" && e.date_time_format && e.length > 31) return "ENTITY_DATE_TOO_LONG";
      }
      for (const b of (content.reply_markup?.inline_keyboard ?? []).flat()) {
        if (b.callback_data && new TextEncoder().encode(b.callback_data).length > 64) return "BUTTON_DATA_INVALID";
      }
    }
    return null;
  }

  of(method: string): any[] {
    return this.calls.filter((c) => c.method === method).map((c) => c.body);
  }

  last(method: string): any {
    return this.of(method).at(-1);
  }
}

// WorldTimeBuddy's place numbers, by the city its search is asked for.
const WORLD_TIME_BUDDY_PLACES: Record<string, string> = { London: "2643743", Amsterdam: "2759794", Tokyo: "1850147" };

let telegram: FakeTelegram;
let modelAnswer: object;

const ai = { run: async () => ({ choices: [{ message: { content: JSON.stringify(modelAnswer) } }] }) } as unknown as Ai;
const botEnv: Env = { DB: env.DB, BOT_TOKEN: env.BOT_TOKEN, AI: ai };

async function request(url: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(url, init) as any, botEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function send(update: object): Promise<void> {
  const res = await request(`${ORIGIN}/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ update_id: 1, ...update }),
  });
  expect(res.status).toBe(200);
}

// Alice types "@tinyinvitebot <query>", the model reads it as `model`, and she sends the result to the group.
async function postEvent(model: object, query = "dinner"): Promise<GroupMessage> {
  modelAnswer = model;
  await send({ inline_query: { id: "q1", from: alice, query, offset: "" } });
  const result = telegram.last("answerInlineQuery").results[0];
  await send({ chosen_inline_result: { result_id: result.id, from: alice, inline_message_id: "msg1", query } });
  const message = new GroupMessage("msg1", result.input_message_content.message_text, result.input_message_content.entities, result.reply_markup.inline_keyboard);
  telegram.messages.set(message.id, message);
  return message;
}

// Someone taps a button by its label. Returns the pop-up Telegram shows them.
async function tap(message: GroupMessage, from: Person, label: string): Promise<{ text?: string; alert: boolean }> {
  const data = message.button(label).callback_data;
  await send({ callback_query: { id: "cb", from, inline_message_id: message.id, data } });
  const answer = telegram.last("answerCallbackQuery");
  return { text: answer.text, alert: answer.show_alert === true };
}

// Someone writes to the bot in a private chat. Returns the bot's replies there.
async function dm(from: Person, text: string, replyTo?: string): Promise<string[]> {
  const before = telegram.of("sendMessage").length;
  const reply_to_message = replyTo ? { message_id: 1, from: { id: 1, is_bot: true, first_name: "Bot" }, chat: { id: from.id, type: "private" }, date: 0, text: replyTo } : undefined;
  await send({ message: { message_id: 2, from, chat: { id: from.id, type: "private" }, date: 0, text, reply_to_message } });
  return telegram.of("sendMessage").slice(before).map((m) => m.text);
}

async function setEmail(person: Person): Promise<void> {
  await dm(person, `/set_email ${person.first_name.toLowerCase()}@test.com`);
}

const at = (day: string, start: string, end: string) => ({ start: `${day}T${start}:00`, end: `${day}T${end}:00` });

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
  fetchMock
    .get("https://api.telegram.org")
    .intercept({ path: /^\/bot[^/]+\/\w+$/, method: "POST" })
    .reply((opts) => {
      const method = opts.path.split("/").pop()!;
      const body = JSON.parse(typeof opts.body === "string" ? opts.body : new TextDecoder().decode(opts.body as Uint8Array));
      return { statusCode: 200, data: JSON.stringify(telegram.answer(method, body)) };
    })
    .persist();
  fetchMock
    .get("https://www.worldtimebuddy.com")
    .intercept({ path: /^\/helper\/locations/ })
    .reply((opts) => {
      const city = new URL(opts.path, "https://www.worldtimebuddy.com").searchParams.get("q") ?? "";
      const id = WORLD_TIME_BUDDY_PLACES[city];
      return { statusCode: 200, data: JSON.stringify(id ? [{ id, text: city }] : []) };
    })
    .persist();
});

beforeEach(async () => {
  for (const table of ["slot_votes", "time_slots", "events", "rsvps", "users"]) await env.DB.exec(`DELETE FROM ${table}`);
  telegram = new FakeTelegram();
});

afterEach(() => {
  expect(telegram.refused).toEqual([]);
});

describe("an event with one time", () => {
  it("is posted with its time and buttons", async () => {
    const message = await postEvent({ title: "Dinner", times: [at("2030-12-21", "19:00", "20:00")] });
    const result = telegram.last("answerInlineQuery").results[0];
    expect(result.title).toBe("Dinner");
    expect(result.description).toBe("Sat 21 Dec 19:00");
    expect(message.text).toBe("📅 Dinner\nSaturday the 21st of December 2030 19:00 to 20:00\n\nAttendees: Alice");
    expect(message.entities).toBeUndefined();
    expect(message.labels).toEqual([["I'm in", "I'm out"], ["Suggest another time", "Edit"], ["Save to Google Calendar", "Set your email"]]);
    expect(message.button("Save to Google Calendar").url).toContain("dates=20301221T190000/20301221T200000");
  });

  it("asks for an email before counting someone in, then tells the organizer", async () => {
    const message = await postEvent({ title: "Dinner", times: [at("2030-12-21", "19:00", "20:00")] });

    expect(await tap(message, bob, "I'm in")).toEqual({ text: 'Please set your email first! Tap "Set email" below to DM me.', alert: true });
    expect(message.button("Set your email").url).toBe("https://t.me/tinyinvitebot?start=set_email");
    const [prompt] = await dm(bob, "/start set_email");
    expect(await dm(bob, "bob@test.com", prompt)).toEqual(["Email set to bob@test.com"]);

    expect(await tap(message, bob, "I'm in")).toEqual({ alert: false, text: "You're in!" });
    expect(message.text).toContain("Attendees: Alice, Bob");
    const notice = telegram.last("sendMessage");
    expect(notice.chat_id).toBe(alice.id);
    expect(notice.text).toBe('Bob has joined your event "Dinner". Send it out if you\'re done.');
    expect(notice.reply_markup.inline_keyboard[0][0].url).toContain("add=bob%40test.com");

    expect(await tap(message, bob, "I'm out")).toEqual({ alert: false, text: "You're out" });
    expect(message.text).toMatch(/Attendees: Alice$/);
  });
});

describe("an event with several times", () => {
  const twoTimes = { title: "Dinner", times: [at("2030-12-21", "19:00", "20:00"), at("2030-12-22", "20:00", "21:00")] };

  it("lets people pick the times they can make", async () => {
    const message = await postEvent(twoTimes);
    expect(message.text).toContain("Which times work?");
    expect(message.labels).toEqual([
      ["Sat 21 Dec 19:00 (1 in)"],
      ["Sun 22 Dec 20:00 (1 in)"],
      ["I'm out", "Suggest a time", "Edit"],
      ["Save to Google Calendar", "Set your email"],
    ]);
    await setEmail(bob);

    expect(await tap(message, bob, "Sun 22 Dec 20:00 (1 in)")).toEqual({ alert: false, text: "You're in for Sun 22 Dec 20:00!" });
    expect(message.text).toContain("Sunday the 22nd of December 2030 20:00 to 21:00\n   ✅ Alice, Bob");
    expect(telegram.last("sendMessage").text).toBe('Bob is in for Sun 22 Dec 20:00 at your event "Dinner". Send it out if you\'re done.');

    expect(await tap(message, bob, "Sun 22 Dec 20:00 (2 in)")).toEqual({ alert: false, text: "You're out for Sun 22 Dec 20:00" });
    await tap(message, bob, "Sat 21 Dec 19:00 (1 in)");
    await tap(message, bob, "Sun 22 Dec 20:00 (1 in)");
    expect(await tap(message, bob, "I'm out")).toEqual({ alert: false, text: "You're out" });
    expect(message.labels.slice(0, 2)).toEqual([["Sat 21 Dec 19:00 (1 in)"], ["Sun 22 Dec 20:00 (1 in)"]]);
  });

  it("saves each time to Google Calendar with the people in for it", async () => {
    const message = await postEvent(twoTimes);
    await setEmail(bob);
    await tap(message, bob, "Sun 22 Dec 20:00 (1 in)");

    await tap(message, alice, "Save to Google Calendar");
    expect(message.text).toContain("📅 Pick the time to save.");
    expect(message.button("📅 Sat 21 Dec 19:00 (1 in)").url).not.toContain("bob");
    expect(message.button("📅 Sun 22 Dec 20:00 (2 in)").url).toContain("add=bob%40test.com");
    await tap(message, alice, "◀ Back");
    expect(message.labels[0]).toEqual(["Sat 21 Dec 19:00 (1 in)"]);
  });

  it("stops offering new times at eight", async () => {
    const times = Array.from({ length: 8 }, (_, i) => at(`2030-12-${10 + i}`, "19:00", "20:00"));
    const message = await postEvent({ title: "Dinner", times });
    expect(message.labels.flat()).not.toContain("Suggest a time");
    await tap(message, alice, "Edit");
    expect(message.labels.flat()).not.toContain("Add a time");
  });
});

describe("suggesting a time", () => {
  it("picks a day, hour and minutes on the message itself", async () => {
    const message = await postEvent({ title: "Dinner", times: [at("2030-12-21", "19:00", "21:00")] });
    await setEmail(bob);

    await tap(message, bob, "Suggest another time");
    expect(message.text).toContain("🕒 New time: pick a day (Wed 18 Dec to Tue 24 Dec). Days with a • already have a time.");
    expect(message.labels.flat()).toContain("Sat 21 •");
    await tap(message, bob, "✕ Cancel");
    expect(message.text).not.toContain("🕒");
    expect(message.labels[0]).toEqual(["I'm in", "I'm out"]);

    await tap(message, bob, "Suggest another time");
    await tap(message, bob, "Sun 22");
    expect(message.text).toContain("🕒 New time on Sunday the 22nd of December 2030: pick the hour.");
    await tap(message, bob, "18:00");
    expect(message.labels[0]).toEqual(["18:00", "18:15", "18:30", "18:45"]);
    expect(await tap(message, bob, "18:30")).toEqual({ alert: false, text: "Added Sun 22 Dec 18:30, you're in for it!" });

    // The new time is as long as the first one.
    expect(message.text).toContain("Sunday the 22nd of December 2030 18:30 to 20:30 (suggested by Bob)\n   ✅ Bob");
    expect(message.labels[1]).toEqual(["Sun 22 Dec 18:30 (1 in)"]);
  });
});

describe("editing", () => {
  it("is only for the organizer", async () => {
    const message = await postEvent({ title: "Dinner", times: [at("2030-12-21", "19:00", "20:00")] });
    expect(await tap(message, bob, "Edit")).toEqual({ alert: true, text: "Only Alice can edit this event." });
    expect(telegram.of("editMessageText")).toEqual([]);
  });

  it("removes a time, but not the last one, and changes the zone keeping the clock times", async () => {
    const message = await postEvent({ title: "Dinner", times: [at("2030-12-21", "19:00", "20:00"), at("2030-12-22", "20:00", "21:00")] });

    await tap(message, alice, "Edit");
    expect(message.text).toContain("✏️ Editing.");
    expect(await tap(message, alice, "✕ Sat 21 Dec 19:00")).toEqual({ alert: false, text: "Removed Sat 21 Dec 19:00" });
    expect(message.text).not.toContain("Saturday");
    expect(await tap(message, alice, "✕ Sun 22 Dec 20:00")).toEqual({
      alert: true,
      text: "An event needs at least one time. Add the new time first, then remove this one.",
    });

    await tap(message, alice, "Time zone: none");
    expect(message.text).toContain("🌐 Pick the time zone");
    expect(await tap(message, alice, "New York (EST)")).toEqual({ alert: false, text: "Times are now in New York (EST)." });
    expect(message.text).toContain("Sun 22 Dec 20:00 to 21:00 EST");
    expect(message.entities![0].unix_time).toBe(Date.UTC(2030, 11, 23, 1) / 1000);

    await tap(message, alice, "◀ Done");
    expect(message.labels.at(-1)).toEqual(["Compare time zones"]);
  });
});

describe("time zones", () => {
  it("shows times with a zone in each reader's own zone", async () => {
    // The longest dates: a Wednesday in September, ending the next day.
    const message = await postEvent({ title: "Call", times: [{ start: "2030-09-25T23:00:00", end: "2030-09-26T01:00:00" }], time_zone: "Europe/London" });
    expect(message.text).toBe("📅 Call\nWed 25 Sep 23:00 to Thu 26 Sep 01:00 BST\n\nAttendees: Alice");
    expect(message.marked).toEqual(["Wed 25 Sep 23:00", "Thu 26 Sep 01:00 BST"]);
    expect(message.entities![0].unix_time).toBe(Date.UTC(2030, 8, 25, 22) / 1000);
    expect(message.button("Save to Google Calendar").url).toContain("dates=20300925T220000Z/20300926T000000Z");
  });

  it("opens WorldTimeBuddy with the event's zone and the zone of whoever taps", async () => {
    const message = await postEvent({ title: "Call", times: [at("2030-12-21", "10:30", "11:30")], time_zone: "Europe/London" });
    const url = message.button("Compare time zones").url!;
    expect(url).toMatch(new RegExp(`^${ORIGIN}/zones/\\w+$`));

    const page = await request(url);
    expect(await page.text()).toContain("Intl.DateTimeFormat().resolvedOptions().timeZone");
    const fromTokyo = await request(`${url}?tz=Asia/Tokyo`, { redirect: "manual" });
    expect(fromTokyo.status).toBe(302);
    expect(fromTokyo.headers.get("Location")).toBe("https://www.worldtimebuddy.com/?qm=1&lid=2643743,1850147&h=2643743&date=2030-12-21&sln=10.5-11.5");
  });

  it("highlights a time that ends after midnight up to midnight", async () => {
    const message = await postEvent({ title: "Call", times: [{ start: "2030-12-21T23:00:00", end: "2030-12-22T01:00:00" }], time_zone: "Europe/London" });
    const res = await request(`${message.button("Compare time zones").url}?tz=Europe/London`, { redirect: "manual" });
    expect(res.headers.get("Location")).toBe("https://www.worldtimebuddy.com/?qm=1&lid=2643743&h=2643743&date=2030-12-21&sln=23-24");
  });

  it("leaves the button out when the text names no zone", async () => {
    const message = await postEvent({ title: "Dinner", times: [at("2030-12-21", "19:00", "20:00")], time_zone: "Middle/Earth" });
    expect(message.entities).toBeUndefined();
    expect(message.labels.flat()).not.toContain("Compare time zones");
  });
});

describe("times counted from now", () => {
  const clockIn = (timeZone: string, ms: number) =>
    new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(ms);

  it("start from the clock in the zone the text names", async () => {
    const before = Date.now();
    const message = await postEvent({ title: "Call", times: [{ in_minutes: 60 }], time_zone: "Asia/Tokyo" }, "call in 1 hour tokyo time");
    const start = message.entities![0].unix_time * 1000;
    expect(start).toBeGreaterThanOrEqual(Math.floor(before / 60_000) * 60_000 + 3_600_000);
    expect(start).toBeLessThanOrEqual(Date.now() + 3_600_000);
    expect(message.text).toContain("GMT+9");
  });

  it("start from the clock in Amsterdam when the text names no zone", async () => {
    const before = Date.now();
    const message = await postEvent({ title: "Call", times: [{ in_minutes: 60 }] }, "call in 1 hour");
    const expected = [before, Date.now()].map((ms) => `${clockIn("Europe/Amsterdam", ms + 3_600_000)} to`);
    expect(expected.some((text) => message.text.includes(text))).toBe(true);
    expect(message.entities).toBeUndefined();
  });
});

describe("old messages and deleted events", () => {
  it("turns a message sent before time slots into an event on the first tap", async () => {
    await env.DB.exec("INSERT INTO rsvps (inline_message_id, user_id) VALUES ('old1', 10)");
    await setEmail(bob);
    const message = new GroupMessage("old1", "📅 Dinner", undefined, [[{ text: "I'm in", callback_data: "y:Dinner:1735689600:1735696800:10" }]]);
    telegram.messages.set(message.id, message);

    expect(await tap(message, bob, "I'm in")).toEqual({ alert: false, text: "You're in!" });
    expect(message.text).toContain("Wednesday the 1st of January 2025 00:00 to 02:00");
    expect(message.text).toContain("Attendees: Alice, Bob");
    expect(message.labels[0]).toEqual(["I'm in", "I'm out"]);
  });

  it("says so when the event is gone", async () => {
    const message = new GroupMessage("gone1", "📅 Dinner", undefined, [[{ text: "I'm in", callback_data: "y:gone123:1" }]]);
    expect(await tap(message, bob, "I'm in")).toEqual({ alert: true, text: "I can't find that event anymore." });
  });
});
