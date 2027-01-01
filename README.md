# AI observability

Shows what your AI coding agent usage costs and where the cost goes. There are two versions:

- **For one person**, described here. It reads Claude Code's local transcripts on your laptop.
- **For a company**, on its own server with Google sign-in. See [Set up the team version](docs/team-setup.md). It is tested only with stand-ins for Google, Cursor and GitHub so far, and tells companies to check their local rules on monitoring employees before they start.

## Run it

You need:

- **Node 24 or later**, from [nodejs.org](https://nodejs.org/en/download). Check with `node --version`. Ubuntu's own package can be too old: on 24.04, `apt` installs Node 18.
- **Claude Code**, used at least once on this computer. Without any sessions to read, the dashboard shows zeros. Chats on claude.ai do not count.

It is developed and tested on Ubuntu 24.04. macOS and Windows are untested, and background running and budget notifications work only on Linux.

```bash
git clone https://github.com/sistla-gautam/ai-observability.git
```

```bash
cd ai-observability
```

```bash
npm start
```

There are no packages to install. Open http://127.0.0.1:4317 on the same computer. The server reads `~/.claude/projects` when it starts and again every minute, so new usage can take a minute to appear. Stop it with Ctrl+C; usage already read is kept.

| Command | What it does |
|---|---|
| `npm start` | Reads new usage and serves the dashboard |
| `npm run ingest` | Reads new usage and exits |
| `npm test` | Runs the tests |
| `npm run labels on` | Labels prompts by type of work while the dashboard runs; `off` stops it |
| `npm run schedule import` | Imports usage once a day in the background (Linux with systemd) |
| `npm run schedule serve` | Keeps the dashboard running in the background |
| `npm run schedule off` | Removes both; imported usage is kept |

Run the schedule command again after changing Node versions or moving Claude Code.

| Variable | Default | Purpose |
|---|---|---|
| `DASHBOARD_PASSWORD` | none | Asks for this password (any user name). Required when `HOST` is not local |
| `HOST`, `PORT` | `127.0.0.1`, `4317` | Where to listen |
| `DB_PATH` | `data/usage.db` | Where usage is kept |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Where Claude Code keeps its data |
| `CLAUDE_BIN` | `claude` | The Claude Code command, used only for labelling |

The password is sent with HTTP Basic authentication, so put a hosted copy behind HTTPS.

## What the numbers mean

- **Costs are API list prices.** They show what the usage would cost on the API, not what a subscription charges.
- **Costs run a little low without telemetry.** Claude Code makes some background requests that it does not write to transcripts. Across the seven sessions with a recorded cost of their own (checked 30 December 2026), these were about 6% of the total.
- **History starts at the first run.** Claude Code deletes transcripts from the command line, VS Code and Zed after 30 days by default. It keeps those from the Claude app's Code tab. Usage already read stays in the database, so import at least monthly, or use `npm run schedule import`.
- **Prices need upkeep.** They live in `src/pricing.ts`. Requests to a model that is not listed are reported as unpriced.

- **Work counts under the folder Claude was working in.** A commit made from a parent folder counts there, not under the repository it went into.
- **"Refused by a rule" includes hooks**, and also a hook that is broken.

## Labels (optional)

`npm run labels on` sorts prompts into types of work, such as bug fix or research, and shows cost by type. The text of each prompt, with the end of the reply before it, goes to Claude Haiku through your signed-in Claude Code. Only the label is saved. Labelling costs about four cents per 100 prompts at API prices.

About three in four labels were right when checked on 60 prompts, so read the totals and not single labels. Details are in `docs/adr/0003-label-prompts-with-haiku-through-claude-code.md`.

## Budgets

Set a monthly limit on the dashboard, for everything or for one project. A desktop notification appears at 80% and at 100%, once each a month (Linux, needs `notify-send`). Changing a budget lets it notify again.

## Telemetry (optional)

Claude Code can also send its usage to the dashboard as it works. That adds the missing background requests, plus lines changed, commits, pull requests, edit decisions, active time and how long requests took. It covers only sessions started after you turn it on, and anything sent while the dashboard is not running is lost.

1. Keep the dashboard running with `npm run schedule serve`.
2. Add this to `~/.claude/settings.json`. If the file already exists, keep what is in it: add these lines to its `env` block, or add the block beside the other settings.

```json
{
  "env": {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "OTEL_METRICS_EXPORTER": "otlp",
    "OTEL_LOGS_EXPORTER": "otlp",
    "OTEL_EXPORTER_OTLP_PROTOCOL": "http/json",
    "OTEL_EXPORTER_OTLP_ENDPOINT": "http://127.0.0.1:4317"
  }
}
```

A request that appears in both telemetry and a transcript is counted once.

## Privacy

The database holds token counts, model, tool and MCP server names, project and transcript paths, session titles, prompt labels, and when prompts, interruptions and compactions happened. The import also reads Zed's thread list, only to tell which sessions ran in Zed. The database never holds prompts, replies or tool input. Prompt text leaves this laptop only if you turn labels on. `data/` is ignored by git.

## How it fits together

`src/sources/` turns a tool's files into requests and tool calls, `src/telemetry.ts` reads what Claude Code sends, `src/store.ts` keeps it all in SQLite, `src/report.ts` prices and groups them (with `src/cache.ts` and `src/budget.ts`), `src/labels.ts` labels prompts, and `src/server.ts` serves the result to `public/`. To add another tool, implement `Source` from `src/types.ts` and list it in `src/main.ts`.

The team version is in `src/team/`, with its own database, and `cli/aiobs.mjs` is the command employees run.

Terms are defined in `CONTEXT.md`; decisions are in `docs/adr/`.
