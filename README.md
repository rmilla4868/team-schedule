# Team schedule

A phone-coverage schedule for the English and Mandarin teams.

- **Managers** see everyone's schedule. They can add items automatically or by hand, edit shifts and breaks, set logins, and send calendar invites.
- **Team members** sign in and see only their own day. The server never sends them anyone else's schedule.
- **Feishu:** every morning the schedule is posted to your Feishu group through a custom bot.

## Set up on Railway (one time, about 15 minutes)

1. **Create the app.** In Railway, click **New Project**, then **Deploy from GitHub repo**, and pick `team-schedule`.
2. **Add the database.** In the same project, click **+ Create** (or **New**), then **Database**, then **PostgreSQL**.
3. **Add the settings.** Open the app service (not the database), go to **Variables**, and add:

   | Name | Value |
   |---|---|
   | `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` (Railway offers this as a reference to the database) |
   | `SESSION_SECRET` | Any long random text, 40+ characters. Keep it private. |
   | `ADMIN_EMAIL` | Your work email. This becomes the first manager login. |
   | `ADMIN_PASSWORD` | Your first password, 8+ characters. You can change it in the app later. |
   | `SCHEDULE_TZ` | `America/Chicago` |
   | `FEISHU_WEBHOOK` | The custom bot's webhook URL (see below) |
   | `FEISHU_SECRET` | Only if you turned on "signature verification" for the bot |
   | `RIPPLING_ICS_URL` | Optional. Rippling's time-off calendar feed (see below) |
   | `APP_URL` | Your site's address from step 4. It adds an "Open the schedule" button to the Feishu post. |

4. **Get a web address.** In the app service, go to **Settings**, then **Networking**, then **Generate Domain**. That's your site, for example `team-schedule-production.up.railway.app`. Put it in `APP_URL`.
5. **Sign in** at that address with `ADMIN_EMAIL` and `ADMIN_PASSWORD`. Your current schedule is already loaded.

### Feishu custom bot

In the Feishu group: **Settings → Bots → Add Bot → Custom Bot**. Copy the webhook URL into `FEISHU_WEBHOOK`. If you turn on **signature verification**, copy that secret into `FEISHU_SECRET`. Don't use the "keyword" option.

In the app, open **Managers and Feishu**:
- Choose the posting time and whether to post on weekdays only.
- Use **Post this day's schedule now** to test it.

### Time off from Rippling

In Rippling, open **Time Off** and look for the option to subscribe to the team's time-off calendar. Copy that link, change `webcal://` at the start to `https://`, and add it in Railway as `RIPPLING_ICS_URL`.

The app checks the feed every 30 minutes and matches each entry to a person by name. If someone's name in Rippling is different from the schedule (for example, an English name versus their legal name), fill in **Name in Rippling** on their card under **Team, shifts and breaks**. You can list more than one name, separated by commas.

People who are off:
- show as **Off** in the day, week and month views
- don't count toward phone coverage
- are never picked for automatic adds and can't be added by hand
- are listed at the top of the Feishu post

### Giving people logins

- **Team members:** open **Team, shifts and breaks**. Make sure each person has their work email, then use **Set password**. Give them the password privately. They can change it after signing in.
- **More managers:** add them under **Managers and Feishu**.

## Updating

Changes pushed to this GitHub repository go live by themselves within a couple of minutes. Schedules, logins and settings are kept in the database, so updates never erase them.

If an update causes a problem, open Railway, go to the app service, then **Deployments**, and redeploy the previous version.

## Running it on your own computer (optional)

```
npm install
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD=changeme123 npm start
```

Without `DATABASE_URL`, it saves to `data.json`, which is only meant for testing.
