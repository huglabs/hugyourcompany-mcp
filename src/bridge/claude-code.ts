import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StartTurn, TurnStatus } from './connection.js';
import { CliRunner, cliVersion, pickEnv, type Env, type RunnerOptions, type TurnReader, type TurnSink } from './runner.js';

export type { TurnSink } from './runner.js';

export interface ClaudeCodeOptions extends RunnerOptions {
  allowEdits: boolean;
  apiKey: string;
  apiUrl: string;
  /** How to start this package's MCP server over stdio, for the CLI to act on the platform. */
  mcpServer: { command: string; args: string[] };
}

const MCP_NAME = 'hugyourcompany';
const READ_TOOLS = ['Read', 'Glob', 'Grep'];
const EDIT_TOOLS = ['Edit', 'Write'];
// What the CLI needs from the bridge's environment; the rest stays out of the child.
const PASSED_ENV = ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'XDG_CONFIG_HOME', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY'];

export function claudeCodeArgs(turn: StartTurn, allowEdits: boolean, mcpConfigPath: string): string[] {
  const tools = allowEdits ? [...READ_TOOLS, ...EDIT_TOOLS] : READ_TOOLS;
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--restricted',
    '--strict-mcp-config',
    '--mcp-config', mcpConfigPath,
    '--tools', tools.join(','),
    '--allowedTools', [`mcp__${MCP_NAME}`, ...tools].join(','),
  ];
  if (turn.resume_session) args.push('--resume', turn.resume_session);
  if (turn.model) args.push('--model', turn.model);
  return args;
}

/** The child's environment: the few variables the CLI needs, and the key and run its MCP server inherits. */
export function claudeCodeEnv(env: Env, apiKey: string, apiUrl: string, runId: number): Env {
  const out = pickEnv(env, PASSED_ENV);
  out.HUGYOURCOMPANY_API_KEY = apiKey;
  out.HUGYOURCOMPANY_API_URL = apiUrl;
  out.HUGYOURCOMPANY_RUN_ID = String(runId);
  return out;
}

export function claudeCodeVersion(command = 'claude'): Promise<string> {
  return cliVersion(command);
}

interface ResultLine {
  type: 'result';
  subtype?: string;
  is_error?: boolean;
  result?: string;
  session_id?: string;
  total_cost_usd?: number;
  usage?: Record<string, number>;
  modelUsage?: Record<string, unknown>;
}

/** Reads `claude -p --output-format stream-json`: the init names the model and the billing, the result ends the turn. */
class ClaudeCodeReader implements TurnReader {
  private apiKeyInUse: boolean | undefined;
  private model = '';
  private result: ResultLine | null = null;

  read(line: Record<string, any>): void {
    if (line.type === 'system' && line.subtype === 'init') {
      if (typeof line.apiKeySource === 'string') this.apiKeyInUse = line.apiKeySource !== 'none';
      if (typeof line.model === 'string') this.model = line.model;
    } else if (line.type === 'result') {
      this.result = line as ResultLine;
    }
  }

  outcome() {
    const r = this.result;
    if (!r) return null;
    return {
      ok: !r.is_error,
      error: r.result || r.subtype || undefined,
      status: turnOutcome(r, this.model, this.apiKeyInUse),
    };
  }
}

/** Runs one Claude Code turn at a time and reports it to the sink. */
export class ClaudeCodeRunner extends CliRunner {
  private readonly configDir: string;
  private readonly configPath: string;

  constructor(private readonly claude: ClaudeCodeOptions, sink: TurnSink) {
    super(claude, sink, 'Claude Code', 'claude');
    // The key is not in the config: the server reads it from the environment it inherits.
    this.configDir = mkdtempSync(join(tmpdir(), 'hugyourcompany-bridge-'));
    this.configPath = join(this.configDir, 'mcp.json');
    writeFileSync(
      this.configPath,
      JSON.stringify({ mcpServers: { [MCP_NAME]: { type: 'stdio', ...claude.mcpServer } } }),
      { mode: 0o600 }
    );
  }

  protected args(turn: StartTurn): string[] {
    return claudeCodeArgs(turn, this.claude.allowEdits, this.configPath);
  }

  protected childEnv(turn: StartTurn): Env {
    return claudeCodeEnv(this.claude.env ?? process.env, this.claude.apiKey, this.claude.apiUrl, turn.run_id);
  }

  protected reader(_turn: StartTurn): TurnReader {
    return new ClaudeCodeReader();
  }

  protected cleanup(): void {
    rmSync(this.configDir, { recursive: true, force: true });
  }
}

function turnOutcome(r: ResultLine, initModel: string, apiKeyInUse: boolean | undefined): Partial<TurnStatus> {
  const u = r.usage ?? {};
  const out: Partial<TurnStatus> = {
    session_id: r.session_id,
    result: r.result,
    // The init names the session's model; models a sub-agent used also show in modelUsage.
    model: initModel || Object.keys(r.modelUsage ?? {})[0] || '',
    usage: {
      input_tokens: u.input_tokens ?? 0,
      output_tokens: u.output_tokens ?? 0,
      cache_read_input_tokens: u.cache_read_input_tokens ?? 0,
      cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0,
    },
  };
  if (typeof r.total_cost_usd === 'number') out.cost_usd = r.total_cost_usd;
  if (apiKeyInUse !== undefined) out.api_key_in_use = apiKeyInUse;
  return out;
}
