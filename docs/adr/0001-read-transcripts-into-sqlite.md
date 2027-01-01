# Read local transcripts into SQLite and price them ourselves

Claude Code offers two sources of usage without an admin key: local transcripts and OpenTelemetry export. We read transcripts, because they cover sessions from before this tool was set up and need no configuration. We copy counts into SQLite because Claude Code deletes most transcripts after 30 days by default (those from the Claude app's Code tab are kept).

Transcripts hold token counts but not cost per request, so we keep a dated price list and work cost out when a report is built. Correcting a price therefore corrects history without reading anything again.

The catch is that transcripts leave out some background requests, about 6% of cost when measured. OpenTelemetry therefore fills the same table as an optional extra. The two are matched on the API's request id, and the transcript wins because it names the project and the subagent.
