# The team version is a separate program with its own database

A company server differs from the single-person tool in almost everything it stores: it has people, keys and Google sign-ins, and no transcripts, titles or prompt labels. It is a second program in `src/team/` with its own database, sharing the price list, the telemetry reader and the page's charts. Adding people to the existing database would have put access checks into code that has never needed them.

- **SQLite stays.** With 1.5 million requests from 100 made-up people over a year (630 MB), a month's report took about 0.35 seconds and a full year 2.1, on a laptop. Costs are added up per day as usage arrives. They are worked out again when prices or the time zone change.
- **The person comes from the key.** The email in telemetry can be changed by the sender, so it is ignored.
- **The key is in Claude Code's settings file**, readable only by its owner, and not supplied by `otelHeadersHelper`. The helper fails without a message and would have to stay installed. A key can only send usage, and can be cancelled from any browser.
- **Text is dropped on arrival.** Fields are copied one by one from a fixed list, so a new text field in telemetry is not stored by accident.
- **Prompt labels are not offered.** The server has no text to label. If they are ever added, labelling runs on the employee's laptop, by their own choice.
- **Each tool keeps its own cost.** Claude Code is shown at list price, Cursor and Copilot as used and as charged. They are never added together.
- **Names are kept as long as usage.** An admin can delete a person sooner.
