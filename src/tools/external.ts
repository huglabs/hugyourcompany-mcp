import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { filterSensitiveContent, type ToolResult } from '../utils/content-filter.js';

/**
 * External tools come from the MCP servers the agent's organization connected. The platform calls
 * those servers and keeps their credentials; this process only lists the tools the agent was given
 * and forwards each call, inside the agent's run.
 */
export const EXTERNAL_PREFIX = 'mcp__';

interface ExternalToolEntry {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  read_only: boolean;
  connection: string;
  tool: string;
}

interface CallResponse {
  status: 'done' | 'pending_approval';
  text?: string;
  is_error?: boolean;
  truncated?: boolean;
  approval_id?: number;
  message?: string;
}

interface ApiClient {
  get(path: string): Promise<unknown>;
  send(method: string, path: string, body?: unknown): Promise<unknown>;
  readonly runId?: string;
}

export function isExternalTool(name: string): boolean {
  return name.startsWith(EXTERNAL_PREFIX);
}

/** The agent's external tools as MCP tools; none when the platform cannot list them. */
export async function listExternalTools(client: ApiClient): Promise<Tool[]> {
  try {
    const res = (await client.get('/agents/me/mcp-tools')) as { tools?: ExternalToolEntry[] };
    return (res.tools ?? []).map((t) => ({
      name: t.name,
      description:
        `[External: ${t.connection}] ` +
        (t.read_only ? '' : 'Waits for the approval of the person you act for; end your turn after calling it. ') +
        t.description,
      inputSchema: { type: 'object', ...t.input_schema } as Tool['inputSchema'],
    }));
  } catch {
    return [];
  }
}

export async function callExternalTool(client: ApiClient, name: string, args: Record<string, unknown> | undefined): Promise<ToolResult> {
  if (!client.runId) {
    throw new Error(`${name} is only available inside an agent run (bridge)`);
  }
  const res = (await client.send('POST', '/agents/me/mcp-tools/call', { name, arguments: args ?? {} })) as CallResponse;
  if (res.status === 'pending_approval') {
    return {
      content: [{ type: 'text', text: `${res.message ?? 'This call waits for approval.'} (approval ${res.approval_id})` }],
    };
  }
  return {
    content: [{ type: 'text', text: filterSensitiveContent(res.text ?? '') }],
    ...(res.is_error ? { isError: true } : {}),
  };
}
