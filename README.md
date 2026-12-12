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

### Editing

Only the organizer can edit. Everyone sees the `Edit` button (Telegram shows everyone the same buttons), and anyone
else who taps it gets a pop-up saying only the organizer can edit. `Edit` turns the buttons into: one button per
time to remove it (with its votes; the last time can't be removed), `Add a time` (the same picker as
`Suggest a time`), and `Time zone`, a short list of zones plus `No zone` (`EDIT_TIME_ZONES` in `src/index.ts`).
Changing the zone keeps the clock times: 19:00 stays 19:00, in the new zone. Moving a time is adding the new one
and removing the old one.

### Time zones

Times stay as written. `@tinyinvitebot dinner saturday at 8` is 8 o'clock with no zone: the message says 20:00, and
the Google Calendar link opens at 20:00 in whatever zone your calendar uses.

Name a zone or place to pin the time to it, like `@tinyinvitebot call friday 7pm London time`. Then the message
shows every reader the time in their own zone, using Telegram's date and time formatting (Telegram apps too old for
that show `19:00 to 20:00 GMT`). Buttons, pop-ups and the time picker can't differ per reader, so they name the
zone (`Fri 18 Dec 19:00 GMT`), and Google Calendar links convert the time to each reader's zone.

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
