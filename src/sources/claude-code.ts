import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { zedSessions } from '../zed.ts';
import { projectOf } from '../project.ts';
import type { McpServer, ParsedFile, Prompt, SessionEvent, Source, ToolCall, UsageRequest } from '../types.ts';

/** How Claude Code records what started a session, and the name people know it by. */
export const APPS: Record<string, string> = {
  cli: 'Command line',
  'claude-desktop': 'Claude app',
  'claude-vscode': 'VS Code',
};

function appOf(entrypoint: string | undefined, sessionId: string, inZed: Set<string>): string | null {
  // Zed runs Claude through the Agent SDK, so only its own thread list tells it apart.
  if (inZed.has(sessionId)) return 'Zed';
  if (!entrypoint) return null;
  return APPS[entrypoint] ?? (entrypoint.startsWith('sdk-') ? 'Agent SDK' : entrypoint);
}

export function defaultRoot(): string {
  return join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
}

/** Reads Claude Code transcripts: `projects/<dir>/<session>.jsonl` and `<session>/subagents/agent-*.jsonl`. */
export function claudeCode(root = defaultRoot(), listZedSessions = zedSessions): Source {
  let inZed = new Set<string>();
  return {
    id: 'claude-code',
    async listFiles() {
      inZed = listZedSessions();
      try {
        const entries = await readdir(root, { recursive: true, withFileTypes: true });
        return entries
          .filter((e) => e.isFile() && e.name.endsWith('.jsonl'))
          .map((e) => join(e.parentPath, e.name))
          .sort();
      } catch (error) {
        // A hosted copy has the database but no transcripts.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
    },
    parseFile: (path) => parseFile(path, inZed),
  };
}

const COMMIT = /(?:^|[;&|(\n])\s*(?:\w+=\S*\s+)*git(?:\s+-[cC]\s+(?:"[^"]*"|'[^']*'|\S+)|\s+--?[\w-]+(?:=\S+)?)*\s+commit(?![\w-])/;
const PULL_REQUEST = /(?:^|[;&|(\n])\s*(?:\w+=\S*\s+)*gh\s+pr\s+create(?![\w-])/;

function resultOf(name: string, input: any): ToolCall['result'] {
  if (/^mcp__.*create_pull_request$/.test(name)) return 'pull_request';
  if (name !== 'Bash' || typeof input?.command !== 'string') return null;
  if (PULL_REQUEST.test(input.command)) return 'pull_request';
  return COMMIT.test(input.command) ? 'commit' : null;
}

function textOf(content: any): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
}

/** Who refused a tool call, if anyone. Older transcripts only say so in the text. */
function refusedBy(record: any, block: any): ToolCall['refusedBy'] {
  const { decision, source } = record.permissionDecision ?? {};
  if (decision === 'reject') return String(source).startsWith('user') ? 'user' : 'rule';
  if (decision) return null;
  const text = textOf(block.content);
  if (text.startsWith("The user doesn't want to proceed")) return 'user';
  return /^(Permission for this action was denied|PreToolUse:\S+ hook error)/.test(text) ? 'rule' : null;
}

/** What was asked, without the notes Claude Code adds around it. A slash command becomes `/name arguments`. */
function askedText(content: any): string {
  const text = textOf(content).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  const command = text.match(/<command-name>([\s\S]*?)<\/command-name>/);
  if (text.startsWith('<command-') && command) {
    const given = text.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1] ?? '';
    return `${command[1]!.trim()} ${given.trim()}`.trim();
  }
  return text.startsWith('<local-command-') ? '' : text;
}

/** The MCP servers a transcript attachment says are available. */
function serversIn(attachment: any): [name: string, label: string | null][] {
  if (attachment.type === 'mcp_instructions_delta') {
    return (attachment.addedNames ?? []).map((name: string, i: number) => [
      // Tool names replace anything but letters, digits, `_` and `-`.
      name.replace(/[^\w-]/g, '_'),
      attachment.addedBlocks?.[i]?.match(/This connector is named "([^"]+)"/)?.[1] ?? null,
    ]);
  }
  if (!attachment.type?.startsWith('deferred_tools')) return [];
  const names = JSON.stringify(attachment).matchAll(/\bmcp__([\w-]+?)__/g);
  return [...new Set([...names].map((m) => m[1]!))].map((name) => [name, null]);
}

async function parseFile(path: string, inZed: Set<string>): Promise<ParsedFile> {
  const requests = new Map<string, UsageRequest>();
  const toolCalls = new Map<string, ToolCall>();
  const failed = new Map<string, ToolCall['refusedBy']>();
  const prompts = new Map<string, Prompt>();
  const events: SessionEvent[] = [];
  const servers = new Map<string, McpServer>();
  let lastReply = '';
  const aiTitles = new Map<string, string>();
  const customTitles = new Map<string, string>();
  let skippedLines = 0;

  const lines = createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let record: any;
    try {
      record = JSON.parse(line);
    } catch {
      skippedLines++;
      continue;
    }

    if (record.type === 'ai-title' && record.aiTitle) {
      aiTitles.set(record.sessionId, record.aiTitle);
    } else if (record.type === 'custom-title' && record.customTitle) {
      customTitles.set(record.sessionId, record.customTitle);
    } else if (record.type === 'user') {
      const content = record.message?.content;
      const results = Array.isArray(content) ? content.filter((b) => b.type === 'tool_result') : [];
      for (const block of results) {
        if (block.is_error) failed.set(block.tool_use_id, refusedBy(record, block));
      }
      if (results.length || record.isSidechain || record.isCompactSummary) continue;
      const by = record.origin?.kind;
      const relayed = by === 'peer';
      if (!relayed && (record.isMeta || (by && by !== 'human'))) continue;
      const text = askedText(content);
      const { sessionId, timestamp } = record;
      if (text.startsWith('[Request interrupted by user')) {
        events.push({ id: record.uuid, sessionId, timestamp, kind: 'interruption' });
      } else if (text) {
        const id = (!relayed && record.promptId) || record.uuid;
        prompts.set(id, { id, sessionId, timestamp, relayed, text, before: lastReply });
      }
    } else if (record.type === 'attachment' && record.attachment) {
      const { attachment } = record;
      for (const [name, label] of serversIn(attachment)) {
        const known = servers.get(name);
        servers.set(name, { sessionId: record.sessionId, name, label: label ?? known?.label ?? null });
      }
      // A prompt sent while the agent was busy.
      const by = attachment.origin?.kind;
      if (attachment.type === 'queued_command' && attachment.commandMode === 'prompt' && !record.isSidechain
        && (by === 'peer' || (!attachment.isMeta && (!by || by === 'human')))) {
        const text = askedText(attachment.prompt);
        const id = attachment.source_uuid || record.uuid;
        if (text) {
          prompts.set(id, {
            id, sessionId: record.sessionId, timestamp: record.timestamp, relayed: by === 'peer', text, before: lastReply,
          });
        }
      }
    } else if (record.type === 'system' && record.subtype === 'compact_boundary' && !record.isSidechain) {
      events.push({ id: record.uuid, sessionId: record.sessionId, timestamp: record.timestamp, kind: 'compaction' });
    } else if (record.type === 'assistant' && record.message?.usage) {
      const { message } = record;
      // `<synthetic>` marks text Claude Code wrote itself, with no API request behind it.
      if (message.model === '<synthetic>') continue;
      // One response is written as several lines, each repeating the same usage,
      // so key by message id: summing lines would count it several times.
      requests.set(message.id, toRequest(record, path, inZed));
      lastReply = textOf(message.content) || lastReply;
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block.type === 'tool_use') {
          toolCalls.set(block.id, {
            id: block.id, requestId: message.id, name: block.name,
            failed: false, refusedBy: null, result: resultOf(block.name, block.input),
          });
        }
      }
    }
  }

  for (const [id, by] of failed) {
    const call = toolCalls.get(id);
    if (call) Object.assign(call, { failed: true, refusedBy: by, result: null });
  }
  return {
    requests: [...requests.values()],
    toolCalls: [...toolCalls.values()],
    prompts: [...prompts.values()],
    events,
    servers: [...servers.values()],
    titles: new Map([...aiTitles, ...customTitles]),
    skippedLines,
  };
}

function toRequest(record: any, path: string, inZed: Set<string>): UsageRequest {
  const { usage, id, model } = record.message;
  const cacheWrite = usage.cache_creation_input_tokens ?? 0;
  const cacheWrite1h = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  return {
    id,
    requestId: record.requestId ?? null,
    sessionId: record.sessionId,
    agentId: record.isSidechain ? (record.agentId ?? basename(path, '.jsonl').replace(/^agent-/, '')) : null,
    timestamp: record.timestamp,
    model,
    project: projectOf(record.cwd),
    app: appOf(record.entrypoint, record.sessionId, inZed),
    input: usage.input_tokens ?? 0,
    cacheWrite5m: cacheWrite - cacheWrite1h,
    cacheWrite1h,
    cacheRead: usage.cache_read_input_tokens ?? 0,
    output: usage.output_tokens ?? 0,
    webSearches: usage.server_tool_use?.web_search_requests ?? 0,
    fast: usage.speed === 'fast',
    usOnly: usage.inference_geo === 'us',
  };
}
