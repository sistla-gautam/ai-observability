# AI observability

Cost and usage insight for AI coding agents.

## Language

**Source**: a coding tool whose usage can be read, such as Claude Code.
_Avoid_: provider, integration

**Session**: one conversation with a coding tool, including the work of its subagents.

**Request**: one billed model response. Claude Code writes a request as several transcript lines that repeat the same usage.
_Avoid_: turn, message

**Project**: the git repository a request was made in, or the working directory when there is none. One session can span several projects.

**App**: where a session ran, such as Zed, VS Code, the Claude app or the command line.
_Avoid_: entrypoint, client

**Cost**: a request's tokens at API list price on the day it was made. Not what a subscription charges.
_Avoid_: spend, bill

**Background request**: a request Claude Code made but left out of its transcripts, such as one that writes a session title. Known only from telemetry.

**Activity**: what a session did other than use tokens, such as lines changed and commits. Known only from telemetry.

**Prompt**: something a person asked for, typed or relayed by another session. A request belongs to the latest prompt before it in its session.
_Avoid_: message, query

**Label**: the type of work a prompt asked for, as judged by a model.
_Avoid_: category, tag

**Outcome**: whether a session made a commit or pull request. A session of only questions, research or planning is not expected to.

**Rewrite**: a cache write that stores what the previous request had already sent, usually because the cache expired during a pause.

**Refusal**: a tool call that was not allowed to run, by a person or by a rule. Not a failure, which ran and went wrong.

**Unpriced request**: a request to a model with no known list price. Reported separately, and counted as $0 in totals.

## Team version

**Person**: an employee who signed in with the company's Google. Identified by Google's id, not by email, which can change.
_Avoid_: user, member

**Key**: what a laptop shows to send usage as one person. It cannot read anything.
_Avoid_: token, password

**Laptop**: a machine connected with a key. One person can have several.

**Used** and **charged**: for Cursor and Copilot, what the usage was worth and what was billed beyond the plan. Neither is a **cost**, which is always list price.
