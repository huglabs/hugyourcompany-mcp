import { execFile } from 'node:child_process';
import type { StartTurn, TurnStatus } from './connection.js';
import { CliRunner, cliVersion, pickEnv, type Env, type RunnerOptions, type TurnReader, type TurnSink } from './runner.js';

// Written from Codex's documented JSONL schema (codex-rs/exec/src/exec_events.rs); no turn of a real
// `codex exec --json` has been captured yet, so the bridge calls this runtime experimental.

export interface CodexOptions extends RunnerOptions {
  allowEdits: boolean;
  apiKey: string;
  apiUrl: string;
  /** How to start this package's MCP server over stdio, for the CLI to act on the platform. */
  mcpServer: { command: string; args: string[] };
  /** Whether Codex bills an API key rather than a ChatGPT plan, as `codex login status` said. */
  apiKeyInUse?: () => boolean | undefined;
}

const MCP_NAME = 'hugyourcompany';
// What the CLI needs from the bridge's environment; the rest stays out of the child.
const PASSED_ENV = [
  'PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'XDG_CONFIG_HOME',
  'CODEX_HOME', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'CODEX_CA_CERTIFICATE', 'SSL_CERT_FILE',
];

/** A value for a `-c key=value` override, which Codex reads as TOML; JSON strings and arrays of them are valid TOML. */
const toml = (v: string | string[]) => JSON.stringify(v);

/**
 * `codex exec` reading the prompt from stdin. Codex has no file-reading tools of its own: it reads
 * through shell commands, so the sandbox, not a tool list, is what keeps it to --cwd — read-only by
 * default, writable there with --allow-edits, and without network either way. The user's config is
 * skipped so that only the platform's MCP server is reachable; the key reaches that server through
 * the environment, never the command line.
 */
export function codexArgs(turn: StartTurn, cwd: string, allowEdits: boolean, mcpServer: CodexOptions['mcpServer']): string[] {
  const args = [
    'exec',
    '--json',
    '--cd', cwd,
    '--sandbox', allowEdits ? 'workspace-write' : 'read-only',
    '--ask-for-approval', 'never',
    '--skip-git-repo-check',
    '--ignore-user-config',
    '-c', `mcp_servers.${MCP_NAME}.command=${toml(mcpServer.command)}`,
    '-c', `mcp_servers.${MCP_NAME}.args=${toml(mcpServer.args)}`,
    '-c', `mcp_servers.${MCP_NAME}.env_vars=${toml(['HUGYOURCOMPANY_API_KEY', 'HUGYOURCOMPANY_API_URL', 'HUGYOURCOMPANY_RUN_ID'])}`,
  ];
  if (turn.model) args.push('--model', turn.model);
  if (turn.resume_session) args.push('resume', turn.resume_session);
  args.push('-');
  return args;
}

/** The child's environment: the few variables the CLI needs, and the key and run its MCP server inherits. */
export function codexEnv(env: Env, apiKey: string, apiUrl: string, runId: number): Env {
  const out = pickEnv(env, PASSED_ENV);
  out.HUGYOURCOMPANY_API_KEY = apiKey;
  out.HUGYOURCOMPANY_API_URL = apiUrl;
  out.HUGYOURCOMPANY_RUN_ID = String(runId);
  return out;
}

export function codexVersion(command = 'codex'): Promise<string> {
  return cliVersion(command);
}

/**
 * Whether Codex bills an API key: what `codex login status` says, else whether a key is in the
 * environment. Undefined when neither tells.
 */
export function codexApiKeyInUse(env: Env, command = 'codex'): Promise<boolean | undefined> {
  const fromEnv = env.CODEX_API_KEY || env.OPENAI_API_KEY ? true : undefined;
  return new Promise((resolve) => {
    execFile(command, ['login', 'status'], { timeout: 15_000, env: pickEnv(env, PASSED_ENV) }, (err, stdout, stderr) => {
      if (err) return resolve(fromEnv);
      resolve(codexLoginMode(`${stdout}\n${stderr}`) ?? fromEnv);
    });
  });
}

/** Reads the mode out of `codex login status`; its wording is not documented, so this only matches the obvious. */
export function codexLoginMode(text: string): boolean | undefined {
  if (/api key/i.test(text)) return true;
  if (/chatgpt/i.test(text)) return false;
  return undefined;
}

interface CodexUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
}

/** Reads `codex exec --json`: the thread names the session, the last agent message is the result, the turn's end carries the usage. */
class CodexReader implements TurnReader {
  private session = '';
  private lastMessage = '';
  private usage: CodexUsage | null = null;
  private failed: string | undefined;

  constructor(private readonly model: string, private readonly apiKeyInUse: boolean | undefined) {}

  read(line: Record<string, any>): void {
    switch (line.type) {
      case 'thread.started':
        if (typeof line.thread_id === 'string') this.session = line.thread_id;
        break;
      case 'item.completed':
        if (line.item?.type === 'agent_message' && typeof line.item.text === 'string') this.lastMessage = line.item.text;
        break;
      case 'turn.completed':
        this.usage = line.usage ?? {};
        break;
      case 'turn.failed':
        this.failed = line.error?.message || 'the turn failed';
        break;
    }
  }

  outcome(): { ok: boolean; error?: string; status: Partial<TurnStatus> } | null {
    if (!this.usage && !this.failed) return null;
    const u = this.usage ?? {};
    const cached = u.cached_input_tokens ?? 0;
    const status: Partial<TurnStatus> = {
      session_id: this.session || undefined,
      result: this.lastMessage,
      model: this.model,
      // Codex counts cached input inside input_tokens; the platform wants them apart, as Claude reports them.
      usage: {
        input_tokens: Math.max((u.input_tokens ?? 0) - cached, 0),
        output_tokens: u.output_tokens ?? 0,
        cache_read_input_tokens: cached,
        cache_creation_input_tokens: 0,
      },
    };
    if (this.apiKeyInUse !== undefined) status.api_key_in_use = this.apiKeyInUse;
    return { ok: !this.failed, error: this.failed, status };
  }
}

/** Runs one Codex turn at a time and reports it to the sink. */
export class CodexRunner extends CliRunner {
  constructor(private readonly codex: CodexOptions, sink: TurnSink) {
    super(codex, sink, 'Codex', 'codex');
  }

  protected args(turn: StartTurn): string[] {
    return codexArgs(turn, this.codex.cwd, this.codex.allowEdits, this.codex.mcpServer);
  }

  protected childEnv(turn: StartTurn): Env {
    return codexEnv(this.codex.env ?? process.env, this.codex.apiKey, this.codex.apiUrl, turn.run_id);
  }

  protected reader(turn: StartTurn): TurnReader {
    return new CodexReader(turn.model, this.codex.apiKeyInUse?.());
  }
}
