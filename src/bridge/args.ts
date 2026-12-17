import { parseArgs } from 'node:util';
import { isAbsolute, resolve } from 'node:path';

type Env = Record<string, string | undefined>;

export const BRIDGE_RUNTIMES = ['claude-code', 'codex', 'antigravity'] as const;
export type BridgeRuntime = (typeof BRIDGE_RUNTIMES)[number];

export interface BridgeConfig {
  agent?: string;
  runtime: BridgeRuntime;
  cwd: string;
  machine: string;
  allowEdits: boolean;
  apiKey: string;
  apiUrl: string;
  wsUrl: string;
}

export const BRIDGE_USAGE = `Usage: hugyourcompany-mcp bridge [options]

Runs your agent's turns on this machine with your own Claude Code, Codex or Antigravity CLI.

Options:
  --agent <slug>        the agent this bridge serves (its key decides; this is a check)
  --runtime <name>      claude-code (default), codex or antigravity (both experimental)
  --cwd <dir>           the only directory the CLI may read (default: the current one);
                        Codex reads it with shell commands in a read-only sandbox;
                        Antigravity runs from ~/.hugyourcompany/agy and reads it as an added folder
  --machine <name>      how the platform shows this machine (default: the hostname)
  --allow-edits         let the CLI also edit files in --cwd
  --token <hya_...>     the agent's key; prefer HUGYOURCOMPANY_API_KEY, a token here
                        stays in your shell history
  -h, --help            show this help

Environment:
  HUGYOURCOMPANY_API_KEY   the agent's key, with the bridge:connect scope
  HUGYOURCOMPANY_API_URL   the platform's API (default: https://hugyc.io/api/v1)
`;

const DEFAULT_API_URL = 'https://hugyc.io/api/v1';

/** The bridge's WebSocket URL, next to the API's REST routes. */
export function bridgeSocketUrl(apiUrl: string): string {
  const url = new URL(apiUrl);
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
  url.pathname = url.pathname.replace(/\/+$/, '') + '/agents/bridge/ws';
  url.search = '';
  url.hash = '';
  return url.toString();
}

export function parseBridgeArgs(
  argv: string[],
  env: Env,
  defaults: { cwd: string; hostname: string }
): { config: BridgeConfig } | { help: true } | { error: string } {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        agent: { type: 'string' },
        runtime: { type: 'string', default: 'claude-code' },
        cwd: { type: 'string' },
        machine: { type: 'string' },
        'allow-edits': { type: 'boolean', default: false },
        token: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    }));
  } catch (err) {
    return { error: (err as Error).message };
  }
  if (values.help) return { help: true };

  const runtime = values.runtime as string;
  if (!(BRIDGE_RUNTIMES as readonly string[]).includes(runtime)) {
    return { error: `--runtime ${runtime} is not supported yet; use ${BRIDGE_RUNTIMES.join(', ')}` };
  }

  const apiKey = (values.token ?? env.HUGYOURCOMPANY_API_KEY ?? '').trim();
  if (!apiKey) {
    return { error: 'set HUGYOURCOMPANY_API_KEY to the agent\'s key (or pass --token)' };
  }

  const apiUrl = (env.HUGYOURCOMPANY_API_URL ?? '').trim() || DEFAULT_API_URL;
  let wsUrl: string;
  try {
    wsUrl = bridgeSocketUrl(apiUrl);
  } catch {
    return { error: `HUGYOURCOMPANY_API_URL is not a URL: ${apiUrl}` };
  }
  if (wsUrl.startsWith('ws:') && !isLocal(new URL(wsUrl).hostname)) {
    return { error: 'refusing to send the key over plain http; use https' };
  }

  const cwd = values.cwd ? (isAbsolute(values.cwd) ? values.cwd : resolve(defaults.cwd, values.cwd)) : defaults.cwd;
  const machine = (values.machine ?? '').trim() || defaults.hostname;

  return {
    config: {
      agent: values.agent?.trim() || undefined,
      runtime: runtime as BridgeRuntime,
      cwd,
      machine,
      allowEdits: values['allow-edits'] as boolean,
      apiKey,
      apiUrl,
      wsUrl,
    },
  };
}

function isLocal(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}
