import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { config } from '../config.js';
import type { ToolInfo } from './types.js';
import { assertReadOnlySoql } from './soqlGuard.js';

const ALLOWLIST = new Set(['list_all_orgs', 'get_username', 'run_soql_query', 'retrieve_metadata']);

type McpState = {
  client: Client;
  tools: ToolInfo[];
};

let state: McpState | null = null;
let startError: string | null = null;

export function getMcpError() {
  return startError;
}

export async function startMcp(aliases: string[]): Promise<McpState | null> {
  if (state) return state;
  startError = null;
  const orgArg = aliases.length ? aliases.join(',') : 'ALLOW_ALL_ORGS';
  const npxArgs = [
    '-y',
    config.mcpPackage,
    '--orgs',
    orgArg,
    '--toolsets',
    'orgs,data',
    '--tools',
    'retrieve_metadata',
    '--no-telemetry',
  ];
  try {
    const transport = new StdioClientTransport({
      command: process.platform === 'win32' ? 'cmd.exe' : 'npx',
      args: process.platform === 'win32' ? ['/c', 'npx', ...npxArgs] : npxArgs,
      stderr: 'pipe',
    });
    const client = new Client({ name: 'spi-server', version: '1.0.0' });
    await client.connect(transport);
    const listed = await client.listTools();
    const tools: ToolInfo[] = (listed.tools ?? []).map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    }));
    state = { client, tools };
    return state;
  } catch (err) {
    startError = err instanceof Error ? err.message : String(err);
    state = null;
    return null;
  }
}

export async function listMcpTools(aliases: string[]): Promise<ToolInfo[]> {
  const s = await startMcp(aliases);
  return s?.tools ?? [];
}

export async function mcpSoql(alias: string, soql: string): Promise<Record<string, unknown>[]> {
  assertReadOnlySoql(soql);
  const s = await startMcp([alias]);
  if (!s) throw new Error(`MCP unavailable: ${startError ?? 'not started'}`);
  if (!s.tools.some((t) => t.name === 'run_soql_query')) {
    throw new Error('MCP run_soql_query is not registered');
  }
  const result = await s.client.callTool({
    name: 'run_soql_query',
    arguments: pickArgs(s.tools, 'run_soql_query', alias, soql),
  });
  return parseToolRows(result);
}

function pickArgs(tools: ToolInfo[], name: string, alias: string, soql: string): Record<string, unknown> {
  const tool = tools.find((t) => t.name === name);
  const props = (tool?.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
  const args: Record<string, unknown> = {};
  if ('query' in props) args.query = soql;
  else if ('soql' in props) args.soql = soql;
  const orgKeys = ['usernameOrAlias', 'targetOrg', 'org', 'alias'];
  for (const k of orgKeys) {
    if (k in props) {
      args[k] = alias;
      break;
    }
  }
  return args;
}

function parseToolRows(result: unknown): Record<string, unknown>[] {
  const r = result as { content?: Array<{ type?: string; text?: string }>; structuredContent?: unknown };
  if (Array.isArray(r.structuredContent)) return r.structuredContent as Record<string, unknown>[];
  const text = r.content?.filter((c) => c.type === 'text').map((c) => c.text).join('\n') ?? '';
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed?.records)) return parsed.records;
    if (Array.isArray(parsed?.result?.records)) return parsed.result.records;
    return [];
  } catch {
    return [];
  }
}

export async function closeMcp() {
  if (state) {
    try {
      await state.client.close();
    } catch {
      /* ignore */
    }
    state = null;
  }
}
