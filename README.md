# telegram-invite

A telegram bot to create calendar events from telegram. Others can RSVP and receive the invite in google calendar.
Without the need to authenticate with your google account.

In any chat type `@tinyinvitebot describe your event and time`.
Click on the generated message to send it.
People can RSVP and you can add it to your calendar with a button. The people who said yes will receive an invite.

### Several possible times

Offer alternatives in the text, like `@tinyinvitebot dinner saturday at 7 or sunday at 8`, and the event gets one
time slot per option. Each slot becomes a button: tap the times you can make (tap again to undo). `I'm out` takes
you out of every time.

Anyone can add a time with `Suggest a time`: the message's buttons turn into a picker (day, hour, minutes).
The new time gets the same length as the first one, you are counted in for it, and the usual buttons come back.

With several times, `Save to Google Calendar` turns the buttons into one calendar link per time. Each link adds
the people who are in for that time as guests.

Everything happens on the message in the group. While someone is picking, everyone sees the picker buttons.

### Time zones

Times are in Amsterdam time (`DEFAULT_TIME_ZONE` in `src/index.ts`) unless the text names another zone, like
`@tinyinvitebot call friday 7pm London time`. The message shows every time in each reader's own time zone, using
Telegram's date and time formatting; Telegram apps too old for that show the time as written, followed by the
zone (`19:00 to 20:00 CET`). Buttons, pop-ups and the time picker can't be shown per reader, so they name the
event's zone (`Sat 19 Dec 19:00 CET`). Google Calendar links are in UTC, so the calendar shows each person the
event in their own zone.

## Setup

Create a bot with [BotFather](https://t.me/BotFather).
Enable inline mode with `/setinline`.
Enable inline feedback with `/setinlinefeedback` (100%), so the bot learns which group message each event became.
Without it the bot learns that on the first button tap instead, and drafts nobody sent are deleted after 30 days.

Then create a cloudflare project. Requires a database and access to AI models.

```
mise i
wrangler d1 create telegram-invite-db
```

Copy the `database_id` into `wrangler.jsonc`. Then:

```
npm run db:migrate:local
npx wrangler secret put BOT_TOKEN
npm run db:migrate:remote
npm run deploy
```

Set the webhook (replace token and worker url):

```
curl -X POST "https://api.telegram.org/bot<TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{"url": "https://telegram-invite.<you>.workers.dev/webhook"}'
```

## Local dev

```
cp .dev.vars.example .dev.vars   # add your BOT_TOKEN
npm run dev                       # starts at localhost:8787
```

Use `cloudflared tunnel` to expose it, then point the webhook at the tunnel URL.
