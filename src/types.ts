/** Token counts for one request, split the way they are billed. */
export interface Usage {
  input: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  output: number;
  webSearches: number;
}

/** One billed model response. */
export interface UsageRequest extends Usage {
  id: string;
  /** The API's own id for the request, which telemetry reports too. */
  requestId: string | null;
  sessionId: string;
  /** Set when a subagent made the request. */
  agentId: string | null;
  /** ISO 8601, UTC. */
  timestamp: string;
  model: string;
  /** Absolute path of the project the request was made in. */
  project: string;
  /** The app the session ran in, such as Zed. Null when the source does not say. */
  app: string | null;
  fast: boolean;
  usOnly: boolean;
}

export interface ToolCall {
  id: string;
  requestId: string;
  name: string;
  /** Returned an error, which includes being refused. */
  failed: boolean;
  /** Who refused it: a person, or a permission rule, mode or hook. */
  refusedBy: 'user' | 'rule' | null;
  /** Set when the call made a commit or opened a pull request. */
  result: 'commit' | 'pull_request' | null;
}

/** Something a person, or another session on their behalf, asked for. */
export interface Prompt {
  id: string;
  sessionId: string;
  timestamp: string;
  /** Sent by another session rather than typed. */
  relayed: boolean;
  /** What was asked. Used for labelling and never stored. */
  text: string;
  /** The reply it answers, which short prompts need to make sense. Never stored. */
  before: string;
}

export interface SessionEvent {
  id: string;
  sessionId: string;
  timestamp: string;
  kind: 'compaction' | 'interruption';
}

/** An MCP server that was available in a session. */
export interface McpServer {
  sessionId: string;
  /** As it appears in tool names: `mcp__<name>__<tool>`. */
  name: string;
  /** The name people know it by, when the source gives one. */
  label: string | null;
}

export interface ParsedFile {
  requests: UsageRequest[];
  toolCalls: ToolCall[];
  prompts: Prompt[];
  events: SessionEvent[];
  servers: McpServer[];
  /** Session titles by session id. */
  titles: Map<string, string>;
  /** Lines that were not valid JSON, such as one still being written. */
  skippedLines: number;
}

/**
 * The seam for a coding tool. A Cursor or Copilot source implements this;
 * storage, pricing and the dashboard do not change.
 */
export interface Source {
  id: string;
  /** Absolute paths of every file that may hold usage. */
  listFiles(): Promise<string[]>;
  parseFile(path: string): Promise<ParsedFile>;
}
