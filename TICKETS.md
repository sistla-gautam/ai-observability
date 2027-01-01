# Tickets

Worked in order. Status is one of: done, in progress, blocked, to do.

## 1. Commit v1 to its local branch

**Status:** done

## 2. Import usage on a schedule

**Status:** done, on since 30 December 2026 (`npm run schedule import`)

Claude Code deletes transcripts from the command line, VS Code and Zed after 30 days by default. Usage that was never imported is lost with them.

Done when:
- [x] Usage is imported every day without anyone starting the tool
- [x] A day missed while the laptop was off is caught up at the next login (systemd `Persistent=true`, not yet seen happen)
- [x] It can be turned off with one command

## 3. Add Claude Code's telemetry export

**Status:** on since 30 December 2026, one check left on or after 6 January 2027

Transcripts leave out some background requests, about 6% of cost. Telemetry reports them, and adds activity that transcripts do not hold. Checked against the [monitoring docs](https://code.claude.com/docs/en/monitoring-usage) on 30 December 2026: lines added and removed, commits, pull requests, edit decisions and active time are all exported.

Limits to know about:
- It only covers sessions started after it is turned on. Nothing is backfilled.
- Data sent while the dashboard is not running is lost, so the dashboard has to run in the background.
- Most edit decisions are made by a permission mode or rule, not by a person. The two are kept apart.

Done when:
- [x] The server accepts Claude Code's metrics and events
- [x] Background requests count once, and never twice with a transcript
- [x] The dashboard shows activity
- [x] Checked against a real Claude Code session
- [x] Turned on for everyday use
- [ ] The 6% gap is measured again after a week

## 4. Add Cursor and GitHub Copilot

**Status:** waiting for an account that has cost data (decided 30 December 2026)

Real cost or team figures need an admin account on a Cursor or Copilot plan.

Showing Cursor sessions and lines without cost was considered and turned down for now.

## 5. Host it behind a password

**Status:** replaced by the team version, tickets 17 to 25 (30 December 2026). A company runs its own server, so there is no host to choose here.

Password protection exists. Still needed:
- A host, with HTTPS
- A way to send usage from the laptop to it
- A choice about project names and session titles, which are personal and would be visible to anyone with the password

## 6. Show cost by app

**Status:** done

Splits cost between Zed, VS Code, the Claude app and the command line.

---

Tickets 7 to 16 are feature ideas from 30 December 2026, all built that day.

## 7. Label prompts by type of work

**Status:** done

Shows cost by type of work: bug fix, new feature, refactor, question, tests, docs, research, planning. A low-cost model labels each new prompt once.

- Off unless turned on. The text goes to the model; only the label is stored.
- Short prompts such as "yes, do it" need the message before them to make sense.

Done when:
- [x] New prompts are labelled in the background, each only once
- [x] The dashboard shows cost by type
- [x] About 30 labels have been checked, and the share that was right is written down (60 checked by Claude Opus 5.6 without seeing the answers: 42 and 47 right in two runs, about three in four)
- [x] No prompt text is in the database
- [x] Decided whether replies get a label too (no, see `docs/adr/0003-label-prompts-with-haiku-through-claude-code.md`)

## 8. Show which sessions led to something

**Status:** done

Separates sessions that ended in a commit or pull request from those that did not. Transcripts show the commands that made them, and telemetry counts both.

Done when:
- [x] Each session shows its commits and pull requests
- [x] Cost is split between sessions with and without a commit
- [x] Sessions that were only questions or research are not shown as failures (easier after 7)

## 9. Reduce cache waste

**Status:** done

Cache writes are the largest cost. Shows which sessions write the most and how much is written again after the cache expired.

Done when:
- [x] Sessions are ranked by cache write cost
- [x] Rewrites after a long pause are told apart from new content

## 10. Budget and alerts

**Status:** done

Done when:
- [x] A monthly limit can be set, for everything or for one project
- [x] The dashboard shows how much is used and where the month is heading
- [x] A desktop notification appears near the limit and at it, once each

## 11. Tool health

**Status:** done

The dashboard already counts calls and failures per tool. This adds why they fail, and which MCP servers are used.

Done when:
- [x] Failures, refusals by you and refusals by a rule are counted apart
- [x] MCP calls are grouped by server, including connected servers that are never used

## 12. Session habits

**Status:** done

Long sessions tend to cost the most in total. Cost per request turned out flat as a session grows. Transcripts mark when a conversation was compacted.

Done when:
- [x] Sessions show their length and number of compactions
- [x] Cost per request is shown as a session grows
- [x] Busiest days and hours are shown

## 13. Rework

**Status:** done

How often work is rejected, interrupted or asked for again. The table fills in as weeks pass.

Done when:
- [x] Rejections and interruptions are shown over time
- [x] Repeated requests are counted (needs 7)

## 14. Cost per result

**Status:** done, cost per 100 lines fills in as telemetry arrives

Cost per commit, per pull request and per 100 lines changed. Lines kept, rather than only written, needs a comparison with git history.

Done when:
- [x] The three figures are shown per project
- [x] The dashboard says these measure volume, not quality
- [x] Decided whether to add lines kept (not now: it means reading the git history of every project, and there are no line counts to compare with yet)

## 15. Compare with a cheaper model

**Status:** done

Prices the same tokens on another model. A cheaper model might need more tokens or attempts, so this is an estimate and must say so.

Done when:
- [x] A model can be picked and the difference is shown per project
- [x] The estimate's limits are stated beside it

## 16. Waiting time and weekly summary

**Status:** done, waiting time covers requests from 30 December 2026 on

Two small additions. Telemetry reports how long each request took. The summary covers cost, projects and changes for the week, built from numbers already stored.

Done when:
- [x] Typical and slowest waits are shown per model
- [x] A weekly summary can be read on the dashboard

---

# Team version

Tickets 17 to 25 were written on 30 December 2026. They were built the same day. **What is left needs real accounts: Google Workspace, a Claude Team or Enterprise plan, Cursor and Copilot.** Those checks are the open boxes below. Setup is described in [docs/team-setup.md](docs/team-setup.md), and decisions in [ADR 0004](docs/adr/0004-separate-team-server.md).

Decided:
- Self-hosted only. A company runs its own server.
- One company per install.
- Employees sign in with Google.

How it works: an employee signs in once from the command line. From then on Claude Code itself sends usage to the company's server, with a personal key. No program of ours keeps running on the laptop.

Facts below were checked in the official documentation on 30 December 2026: [Claude Code telemetry](https://code.claude.com/docs/en/monitoring-usage), [managed settings](https://code.claude.com/docs/en/managed-settings), [Google sign-in](https://developers.google.com/identity/openid-connect/openid-connect), [Google token expiry](https://developers.google.com/identity/protocols/oauth2), [Cursor Admin API](https://cursor.com/docs/account/teams/admin-api) and GitHub's [Copilot metrics](https://docs.github.com/en/rest/copilot/copilot-usage-metrics) and [billing](https://docs.github.com/en/rest/billing/usage) APIs.

Suggested order: 17, 18, 19, 20, 21, 22, 23, then 24 and 25 when there are accounts to test with.

## 17. Company server

**Status:** done

One server holds the dashboard and the database for one company. Today's tool assumes one person on one laptop, and reads everything into memory for each report.

Done when:
- [x] A company can install and update it from written steps, with its settings in one file
- [x] It refuses to start beyond the local machine without HTTPS, set up directly or through a proxy
- [x] Backup and restore are documented and tried, including SQLite's `-wal` file
- [x] Reports stay fast with a year of made-up data for 100 people. If SQLite cannot manage, that decides whether to change it
- [x] The single-person version still works as it does now

Tried: a year of made-up data for 100 people, 1.5 million requests. A month's report took about 0.35 seconds and a year's 2.1, so SQLite stays. Direct HTTPS and a restored backup were tried too.

## 18. Sign in to the dashboard with Google

**Status:** built; one test needs a real Google Workspace

The company creates a Google sign-in app in Google Cloud and puts its two values in the server's settings. This replaces the shared password on a company server.

Details to get right:
- Google's sign-in page can suggest the company domain, but that does not enforce it. The server must check the `hd` value inside the signed ID token.
- People are identified by the token's `sub` value, since an email address can change.
- Client secrets stay on the server and out of git.

Done when:
- [ ] Only accounts from the company's domain get in, tested with an outside account
- [x] The first admin is named in the settings file, and admins can add others
- [x] Admins see everyone; everyone else sees only their own usage
- [x] Both rules are enforced by the server, not only hidden on the page

Tested with a stand-in for Google, which sent an outside account, an unverified email and tampered sign-ins.

Left: sign in with a real company account, and be refused with an outside one.

## 19. One-time login from the command line

**Status:** done

An employee runs one command, such as `aiobs login`. It opens the browser, or shows a link and a code when there is none. They sign in through the company's server, which gives the command line a personal key.

Details to get right:
- The command talks only to the company's server, so no Google secret is on any laptop.
- The key goes in the telemetry settings as `OTEL_EXPORTER_OTLP_HEADERS`, or is supplied by Claude Code's `otelHeadersHelper`, which keeps it out of the settings file. Choose one.
- The key can only send usage. It cannot read anything.
- Existing settings are backed up and kept, as was done for ticket 3.

Done when:
- [x] One command is enough, and usage from the next session arrives under the right person
- [x] It works over SSH, without a browser on that machine
- [x] `aiobs logout` removes the key from the laptop and cancels it on the server
- [x] The server stores only a hash of each key
- [x] It says so if telemetry is already sent somewhere else, instead of replacing it

Tried with a real Claude Code session against a server on this laptop, signed in through the stand-in for Google. The key goes in the settings file; ADR 0004 says why.

## 20. Remove access when someone leaves

**Status:** built; one test needs a real Google Workspace

Removing a Google account does not tell our server anything by itself. The server has to ask.

- The server keeps each person's Google refresh token and tries it daily. A refused token cancels their keys and signs them out.
- Google's documentation lists why a token stops working but does not name account deletion, so this must be tried with a real Workspace account.
- A failed connection to Google must not count as a refusal.

Done when:
- [ ] Suspending a test account cuts off its keys and dashboard within a day
- [x] An admin can cut someone off at once
- [x] Past usage stays in the totals, and it is decided how long a name is kept

Tested with the stand-in: a refusal cuts access off, an unreachable Google does not. Names are kept as long as usage, one year unless the settings say otherwise.

Left: suspend and delete a real test account, and see how soon Google refuses its token.

## 21. Show who, and where each figure comes from

**Status:** done

Every figure can be split by person, tool, app, model, project and source (telemetry, admin API or transcript).

Details to get right:
- The person comes from the key, not from the `user.email` in telemetry, which the sender could change.
- Telemetry does not name a project by default. `OTEL_METRICS_INCLUDE_REPOSITORY=1` adds the repository, from Claude Code 2.1.269 on. Work outside a repository shows as unknown.
- Telemetry has no session titles, and today's tool reads several figures only from transcripts: prompts, compactions, refusals and connected servers. Check which of these telemetry events can replace, and leave out the rest.

Done when:
- [x] The dashboard filters by person, and a figure's source can be seen
- [x] Two people's work in the same repository counts as one project
- [x] Figures that telemetry cannot supply are hidden for teams, not shown as zero
- [x] Totals still count a request once when it arrives from two sources

Session lists, busiest hours, rework and connected servers are left out for teams. Claude Code comes only from telemetry, so a request cannot arrive from two sources. One sent twice counts once. The page names the source of each tool's figures.

## 22. Privacy for employees

**Status:** done

Done when:
- [x] Prompt text is never collected by default, and the server drops it if a laptop sends it anyway
- [x] Prompt labels are off by default. It is decided whether the company or each person turns them on, and where labelling runs, since the server has no prompt text
- [x] Each person can see everything stored about them on one page
- [x] The page says who else can see it
- [x] An admin can set how long usage is kept, and delete one person's data
- [x] The README and setup guide tell companies to check their local rules on monitoring employees before they start

Labels are not offered for teams at all.

## 23. Set up every laptop at once

**Status:** built; one test needs a Claude Team or Enterprise plan

Admins can deliver Claude Code's telemetry settings to everyone through managed settings: a file on each laptop, device management, or the claude.ai admin console on Team and Enterprise plans.

- Managed settings should hold the server address and what to send. The personal key stays in each person's own settings.
- If managed settings also set the headers, Claude Code removes conflicting settings of the employee's, so a shared key there would lose who sent what.
- Managed settings carry no sign-in, so each person still runs the login command once.

Done when:
- [ ] The setup guide has a tested example for the file and for the admin console
- [x] It is confirmed that a managed address works together with a personal key
- [x] The admin page shows who has not sent anything yet

A managed file was tried with real Claude Code and a personal key on Linux: usage went to the managed address with the person's key.

Left: the same from the claude.ai admin console.

## 24. Cursor for the team

**Status:** built; tests need a Cursor team account

Cursor's Admin API reports each usage event with the person's email, model, tokens and the amount charged. The server fetches it with an admin key, at most once an hour as Cursor asks. Nothing is installed on laptops.

- Ordinary events carry a conversation id but no project.
- Amounts are what Cursor charges, not API list price, so they need their own label.
- Cursor's documentation address now forwards to docs.grok.com. Check the address and the API again before building.

Done when:
- [x] Cursor usage appears per person, matched by email
- [x] Fetching again never counts an event twice
- [x] Charged amounts and list prices are never added together without saying so

The address and the API were checked again on 30 December 2026. Tested against made-up answers in the documented format. The boxes are ticked for that, not for a real account.

Left: fetch from a real team and compare with Cursor's own dashboard.

## 25. GitHub Copilot for the team

**Status:** built; tests need a Copilot organization account

GitHub's billing API reports AI credit use per organization, and can be asked for one person, day and model, with amounts and token counts. A separate metrics API gives daily activity per person, once the "Copilot usage metrics" policy is on.

- These are daily totals. There are no sessions or single requests, so session views leave Copilot out.
- People are GitHub user names, so each must be matched to a Google account.

Done when:
- [x] Copilot cost and activity appear per person and day
- [x] An admin can match GitHub names to people, and unmatched names are listed
- [ ] The key used has only the access it needs

Tested against made-up answers in the documented format. The boxes are ticked for that, not for a real account.

Left: fetch from a real organization, compare with GitHub's billing page, and find the least access the token works with. GitHub's billing documentation does not say.
