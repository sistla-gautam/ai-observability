import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export { usageIn as usageOf } from '../src/server.ts';

export const tempDir = () => mkdtempSync(join(tmpdir(), 'ai-observability-'));

export function writeJsonl(path: string, records: (object | string)[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, records.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n');
}

export function assistant(id: string, over: { usage?: object; content?: object[]; model?: string; [key: string]: unknown } = {}) {
  const { usage, content, model, ...record } = over;
  return {
    type: 'assistant', sessionId: 's1', isSidechain: false, cwd: '/work/app', timestamp: '2026-12-10T10:00:00.000Z',
    message: {
      id, model: model ?? 'claude-opus-5-6', content: content ?? [],
      usage: {
        input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 300,
        cache_creation: { ephemeral_1h_input_tokens: 200, ephemeral_5m_input_tokens: 100 },
        server_tool_use: { web_search_requests: 0 }, speed: 'standard', inference_geo: 'global', ...usage,
      },
    },
    ...record,
  };
}
