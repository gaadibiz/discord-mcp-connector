# Discord MCP Connector

Connect your Discord server to **any AI**: ChatGPT, Claude, Gemini, Cursor, VS Code, or anything else that speaks the [Model Context Protocol](https://modelcontextprotocol.io). Then ask it questions about your server in plain language:

> "Who didn't post their daily status today?"
> "Give me this month's daily status report as a table."
> "What did Rahul work on this week?" · "Who worked on the Payments project in December?"
> "Who is on leave next week?"
> "How many deployments failed this week, and which apps?"
> "Did all database backups succeed last night? Was any DB down, and for how long?"

Built for engineering teams that run their day on Discord: standups in a channel, a leaves channel, and bots posting deployments, backups and alerts.

## Features

- **Daily status report**: shows who posted, who missed, and who was on leave, for each day and each person, with a compliance %. Weekends and holidays are skipped.
- **Leave detection** from free text, for example "unavailable on 22 and 23 December", "leave 24-27 Dec", "kal chutti", "on leave tomorrow".
- **Reminder**: at a time you choose (e.g. 10 PM), it @mentions everyone who hasn't posted, except people on leave.
- **Notification analytics**: success/failure counts per day, app, project, database or workspace, plus downtime tracking. Ready-made presets for **Coolify**, **Databasus**, **GitHub Actions** and **uptime monitors**, and a generic mode for anything else.
- **Read and search** any channel or thread the bot can see.
- **Works everywhere**: stdio for desktop apps, plus Streamable HTTP and legacy SSE for web apps (ChatGPT connectors, Claude.ai). It includes the `search` and `fetch` tools that ChatGPT deep research uses.
- **Read-only by default.** The only message it posts is the optional reminder.

---

## Quick start (5 minutes)

### 1. Create a Discord bot

Discord only lets apps read messages through a bot. A webhook can only *send* messages. A private bot in your own server does **not** need Discord verification; that is only required for bots in 100+ servers.

1. Go to https://discord.com/developers/applications and choose **New Application**.
2. On the **Bot** tab:
   - Click **Reset Token** and copy the token.
   - Turn **ON** these two settings:
     - **Message Content Intent**
     - **Server Members Intent**
3. Keep that tab open. The setup wizard in the next step will give you the invite link.

### 2. Install and run setup

```bash
git clone https://github.com/gaadibiz/discord-mcp-connector.git
cd discord-mcp-connector
npm install
npm run setup
```

The wizard:
- checks your token,
- gives you the invite link if the bot isn't in your server yet,
- lists your channels,
- asks which channel is which, and which preset each notification channel uses,
- then writes `.env`, `sources.json` and `team.json`.

**Private channels:** the bot only sees channels it has access to. For each private channel, go to **Edit Channel → Permissions → Add members or roles → (your bot)** and give it:
- **View Channel** and **Read Message History**
- **Send Messages** as well on the daily-status channel, if you want reminders.

### 3. Connect your AI

| App | How |
|---|---|
| **Claude Desktop** | Settings → Developer → Edit Config. Paste the JSON that setup printed, then restart. |
| **Claude Code** | `claude mcp add discord -- node /path/to/discord-mcp-connector/src/index.js` |
| **VS Code (Claude / Copilot)** | Add the same command as an MCP server (for example `.mcp.json` / `.vscode/mcp.json`). |
| **Cursor** | Settings → MCP → Add server, with the same command. |
| **Gemini CLI** | In `~/.gemini/settings.json`, add `{"mcpServers":{"discord":{"command":"node","args":["/path/to/src/index.js"]}}}` |
| **ChatGPT / Claude.ai (web, mobile)** | These need a public HTTPS URL. See [Deploy](#deploy-for-chatgpt-claudeai-and-reminders). |

Try the tools without any AI: `npm run inspect` opens the MCP Inspector in your browser.

---

## Configuration

`npm run setup` creates these files. You can also copy the `*.example.json` files and edit them by hand.

| File | Contains | Commit it? |
|---|---|---|
| `.env` | `DISCORD_BOT_TOKEN`, timezone, HTTP keys | **Never** |
| `sources.json` | Short names → channels, plus a preset for each | No (it's yours) |
| `team.json` | Daily status rules | No |

On a hosting platform, `npm run print-env` prints `SOURCES_JSON=...` and `TEAM_JSON=...` lines you can paste as environment variables.

### sources.json

```json
{
  "daily-status": { "name": "daily-status", "preset": "tasks" },
  "leaves":       { "name": "leaves", "preset": "leaves" },
  "deployments":  { "name": "coolify-notifications", "preset": "coolify" },
  "db-backups":   { "name": "db-backups", "preset": "databasus" },
  "db-health":    { "name": "db-backups", "preset": "databasus-health" }
}
```

- `name` is the channel name. You can add `"id"` (Developer Mode → right-click a channel → Copy Channel ID); it is faster and survives renames.
- `description` (optional) tells the AI what the channel is for.
- Any preset setting can be overridden per source: `only_matching`, `success_patterns`, `failure_patterns`, `subject_fields`, `subject_patterns`, `breakdowns`, `track_downtime`.

### Presets

| Preset | Recognises | Groups by |
|---|---|---|
| `coolify` | Embeds such as "✅ New version successfully deployed" / "❌ Deployment failed" | App name, project, environment |
| `databasus` | `✅ Backup completed for database "X" (workspace "Y")` / backup failed | Database, workspace |
| `databasus-health` | `❌ [X] DB is unavailable` / `✅ [X] DB is online` | Database, **with downtime** |
| `github-actions` | GitHub webhook embeds `[owner/repo] ...` | Repository |
| `uptime` | Uptime Kuma / Better Stack style down/up alerts | Monitor, **with downtime** |
| `generic` | Anything: keywords (success / failed / ✅ / ❌ …) plus embed colour (green/red) | n/a |

Adding a preset for another tool takes about 10 lines in [`src/presets.js`](src/presets.js). PRs welcome!

### team.json (daily status)

| Key | Meaning | Default |
|---|---|---|
| `work_days` | Days a status is expected | Mon–Fri |
| `holidays` | `"YYYY-MM-DD"` days that aren't counted | `[]` |
| `members` | Leave as `[]` to treat everyone who posted in the last `auto_roster_days` as the team. Or list user IDs. | `[]` |
| `exclude` | Names or IDs never counted or tagged (e.g. managers) | `[]` |
| `day_starts_at_hour` | A post at 1 AM still counts for the previous day when this is `4` | `4` |
| `backfill_days` | Late status counts for the right day. If the first 1–2 lines say "Yesterday's update", "kal ka task", "Status 22 Dec" or "22–24 Dec", it counts for those days (up to N days back) and is shown as `posted_late`. `0` turns this off. | `3` |
| `half_day_counts_as_leave` | If `false`, people on a half day must still post | `false` |
| `reminder.time` / `reminder.message` | When to remind and what to say. `{mentions}` is replaced by the tags. | `22:00` |

**Leaves** are read from free text in the leaves channel. Supported formats:
- "today", "tomorrow", "kal", "on Monday"
- "24 Dec", "Dec 24", "24/12/2026"
- "22 and 23 December", "24-27 Dec", "from 30 Dec to 2 Jan", "for 3 days from 24 Dec"

Rules:
- If a message @mentions someone, the leave counts for that person (e.g. HR posting on someone's behalf). `@everyone` is ignored.
- Messages containing "cancel" are ignored.
- Replies such as "approved" are ignored.
- Every report links the leave messages it used. Messages it couldn't understand are listed so you can check them.

The **reminder** only runs in the deployed (HTTP) server with `REMINDER_ENABLED=true`, or with `npm run reminder`. It never runs inside local AI chats, so people are never tagged twice. To preview it: `npm run reminder:dry`.

---

## Deploy (for ChatGPT, Claude.ai and reminders)

Web apps need a public **HTTPS** URL, and the reminder needs an always-on process. The repo includes a `Dockerfile`, so any Docker host works: Coolify, Render, Railway, Fly.io, or a VPS.

Environment variables:

```
DISCORD_BOT_TOKEN=...
TRANSPORT=http
DEFAULT_TIMEZONE=Asia/Kolkata
MCP_API_KEYS=<long random secret, e.g. `openssl rand -hex 32`>
REMINDER_ENABLED=true            # optional
SOURCES_JSON=...                 # from `npm run print-env`
TEAM_JSON=...                    # from `npm run print-env`
```

**Coolify example:**
1. Choose New Resource → Application → your fork of this repo.
2. Set Build Pack to **Dockerfile** and Port to **3000**.
3. Add a domain (Coolify issues the SSL certificate).
4. Add the environment variables above and click **Deploy**.
5. Check that `https://your-domain/health` returns `{"ok":true}`.

Run **one** instance with `REMINDER_ENABLED=true`.

Endpoints:
- `POST /mcp`: Streamable HTTP
- `GET /sse`: legacy SSE
- `GET /health`

The API key can be sent as:
- `Authorization: Bearer <key>`
- `X-API-Key`
- `?key=`
- or in the URL path: `/mcp/<key>`. Use this form for apps where you can only paste a URL.

### ChatGPT

The connector is saved in your ChatGPT **account**, so it then works on web, desktop and mobile. Custom connectors need a paid plan. On Business/Enterprise workspaces, an admin may need to allow them.

1. Go to **Settings → Apps & Connectors → Advanced settings** and turn on **Developer mode**.
2. Click **Create**, and enter:
   - **Name**: Discord
   - **URL**: `https://your-domain/mcp/<MCP_API_KEY>`
   - **Authentication**: *No authentication*. The key is already in the URL.
3. In a chat, enable the connector from the **+** / tools menu and ask away.

### Claude.ai

Go to **Settings → Connectors → Add custom connector** and use the same URL. On Team/Enterprise plans, an owner adds it for the organisation.

Treat the URL with the key like a password. To revoke access, change `MCP_API_KEYS` and redeploy.

---

## Tools

| Tool | What it does |
|---|---|
| `daily_status_report` | Who posted, who was on leave and who missed, per day and per person (compliance %). Includes status text for single days. |
| `get_updates_by_person` | Status updates grouped by person. `user=` gives one person's logs; `contains=` finds everyone who worked on a project. |
| `get_leaves` | Parsed leaves (person, from, to, link) |
| `analyze_notifications` | Success/failure totals, by app/database/project/day, the failures with links, and downtime |
| `get_messages` · `search_messages` · `get_message` | Read or search any channel/thread |
| `list_sources` · `list_channels` · `list_threads` · `list_servers` · `find_user` | Discovery |
| `search` · `fetch` | Standard tools for ChatGPT connectors / deep research |
| `send_message` | Only when `ALLOW_WRITE=true` |

## Commands

```bash
npm run setup          # interactive setup
npm start              # stdio MCP server (what desktop AI apps launch)
npm run start:http     # HTTP MCP server (+ reminder if enabled)
npm run reminder       # only the daily reminder scheduler
npm run reminder:dry   # who would be tagged right now (posts nothing)
npm run print-env      # SOURCES_JSON / TEAM_JSON for hosting
npm run inspect        # MCP Inspector UI
npm test               # offline tests (no Discord needed)
```

## Troubleshooting

| Problem | Fix |
|---|---|
| `401 Unauthorized` | The token is wrong. Reset it on the Bot tab and paste the new one. |
| `Missing access` / `403` | The bot can't see a private channel. Add it in the channel's Permissions. |
| Messages come back empty | Turn on **Message Content Intent**. |
| A leave wasn't detected | Check `unrecognised_leave_messages` in the report. Writing dates like "Leave 24-27 Dec" always works. |
| Counts look wrong for your bot | Pick another preset, or set `only_matching` / `success_patterns` / `failure_patterns` on that source. |
| ChatGPT says it can't connect | The URL must be public HTTPS. Check `/health`, and that the key is in the URL. |

## Privacy and security

- The server only reads channels you give the bot access to, and it stores nothing.
- Messages are sent to the AI you connect, and only when it calls a tool.
- Keep `.env` and your connector URL private.

## License

MIT
