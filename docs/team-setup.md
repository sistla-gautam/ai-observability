# Set up the team version

One company runs one server. Employees sign in with their work Google account, and Claude Code on each laptop sends its usage straight to that server. Admins see everyone; everyone else sees their own usage.

**Before you start:** many places have rules on monitoring employees, such as telling them first or agreeing it with a works council. Check yours. What is stored is listed under [Privacy](#privacy).

## 1. Create the Google sign-in

In Google Cloud, in a project that belongs to your company's Google Workspace:

1. Set up the OAuth consent screen with audience **Internal**.
2. Create an OAuth client of type **Web application**.
3. Add the redirect address `https://ai.example.com/auth/callback`, with your own address.
4. Keep the client ID and client secret for the next step.

## 2. Install the server

You need Node 24 or later, and a machine that laptops can reach over HTTPS.

```bash
git clone https://github.com/sistla-gautam/ai-observability.git
```

```bash
cd ai-observability && cp team.example.json team.json && chmod 600 team.json
```

Fill in `team.json`. It holds secrets, is ignored by git, and the server refuses to start if other accounts on the machine can read it.

| Setting | Purpose |
|---|---|
| `publicUrl` | The address employees open. Must be HTTPS |
| `google` | Client ID, client secret and your Workspace domain. Only accounts of that domain get in |
| `admins` | Emails of the first admins. They can add others on the Admin page |
| `listen` | Where the server listens. `127.0.0.1:4318` by default |
| `behindProxy` | `true` when a proxy such as Caddy or nginx provides HTTPS |
| `tls` | `{ "cert": "…", "key": "…" }`, files for HTTPS without a proxy. Restart after renewing them |
| `database` | Where usage is kept. `data/team.db` by default |
| `timeZone` | Decides where a day starts |
| `retentionDays` | How long usage is kept. 365 by default |
| `cursor` | Optional: `{ "apiKey": "…" }`, see [Cursor](#cursor) |
| `copilot` | Optional: `{ "organization": "…", "token": "…" }`, see [GitHub Copilot](#github-copilot) |

Then start it, and keep it running with your usual service manager:

```bash
npm run team
```

With Caddy as the proxy, the whole configuration is `ai.example.com { reverse_proxy 127.0.0.1:4318 }`. With another proxy, allow request bodies of 10 MB. Changing the Google client secret makes the stored Google tokens unreadable, so everyone has to sign in again.

## 3. Connect each laptop

Each person runs this once. It needs Node 18 or later. The dashboard shows it with your address filled in.

```bash
curl -fsSo aiobs.mjs https://ai.example.com/aiobs.mjs
```

```bash
node aiobs.mjs login https://ai.example.com
```

It prints a link and a code, and opens the browser when there is one, so it also works over SSH. After approval it adds the telemetry settings and a personal key to `~/.claude/settings.json`, keeping a copy of the old file in `~/.claude/backups`. Usage arrives from the next session on. The key can only send usage, not read it.

`node aiobs.mjs logout` removes the key from the laptop and cancels it on the server. If Claude Code already sends telemetry somewhere else, login changes nothing and says so.

## 4. Optional: manage the settings for everyone

Managed settings fix the server address and what is sent, so nobody can point it elsewhere by accident. Everyone still runs the login command once, because the personal key says whose usage it is.

```json
{
  "env": {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "OTEL_METRICS_EXPORTER": "otlp",
    "OTEL_LOGS_EXPORTER": "otlp",
    "OTEL_EXPORTER_OTLP_PROTOCOL": "http/json",
    "OTEL_EXPORTER_OTLP_ENDPOINT": "https://ai.example.com",
    "OTEL_METRICS_INCLUDE_REPOSITORY": "true",
    "OTEL_METRICS_INCLUDE_ENTRYPOINT": "true"
  }
}
```

**Do not add `OTEL_EXPORTER_OTLP_HEADERS` here.** Claude Code would then drop each person's own key.

- **As a file**, through device management or by hand:
  - macOS: `/Library/Application Support/ClaudeCode/managed-settings.json`
  - Linux and WSL: `/etc/claude-code/managed-settings.json`
  - Windows: `C:\Program Files\ClaudeCode\managed-settings.json`
- **From the claude.ai console**, on Team and Enterprise plans: paste the same JSON under Organization settings > Claude Code > Managed settings. Some sessions ask the employee to approve the address first, such as those signed in with an API key.

The file was tried with a personal key on Linux on 30 December 2026. The console was not, because it needs a Team or Enterprise plan. Try it on one laptop first.

The Admin page lists who has not sent anything yet, including emails you expect that never signed in.

## Cursor

Create an Admin API key in Cursor's team settings and add it as `cursor.apiKey`. Usage is fetched hourly and matched to people by email. Nothing is installed on laptops.

## GitHub Copilot

Turn on the "Copilot usage metrics" policy, then create a token as an owner of the organization and add it with the organization's name. For a classic token, GitHub asks for the `read:org` scope for seats and activity. Its billing page asks only that the token's owner is an organization administrator and names no scope. Usage is fetched daily. Match GitHub names to people on the Admin page.

Neither has been tried with a real account yet, only against made-up answers in the documented format.

## When someone leaves

The server asks Google about each account daily. When Google refuses, it cancels that person's keys and signs them out. An unreachable Google changes nothing. For an immediate stop, use **Cut off** on the Admin page.

Past usage and the name stay until `retentionDays` have passed. **Delete data** removes both at once, and totals drop accordingly.

## Back up, restore and update

This is safe while the server runs. Do not copy the database file yourself: recent usage is in a second file beside it.

```bash
npm run team:backup -- /backups/team-2026-12-30.db
```

To restore, stop the server, move `team.db`, `team.db-wal` and `team.db-shm` away, put the backup in place as `team.db`, and start it again. Deleted people come back with an old backup, so delete them again.

To update, back up, run `git pull` and restart.

## Privacy

- **Stored:** the time, model, app, repository, token counts and duration of each request; counts of prompts, tool calls, compactions, commits, pull requests and lines; names and work emails; and what Cursor and Copilot report about each person.
- **Never stored:** prompts, replies, code, commands and file names. The server drops them even if a laptop is set to send them.
- **Not offered for teams:** labels of prompts by type of work, and working hours.
- Everyone can see and download what is stored about them, and who else can see it, under **My data and laptops**.
