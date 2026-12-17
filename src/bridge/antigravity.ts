import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { StartTurn, TurnStatus } from './connection.js';
import { CliRunner, cliVersion, pickEnv, type Env, type RunnerOptions, type TurnReader, type TurnSink } from './runner.js';

// Checked against real `agy` 1.5.31 turns on 2026-12-16; the shapes the docs left out are noted where
// they are read. See docs/knowledge/decisions/architecture/adr-022-bridge-runtime.md.

export interface AntigravityOptions extends RunnerOptions {
  allowEdits: boolean;
  apiKey: string;
  apiUrl: string;
  /** How to start this package's MCP server over stdio, for the CLI to act on the platform. */
  mcpServer: { command: string; args: string[] };
  /** The folder the CLI runs in, holding the bridge's MCP config; defaults to ~/.hugyourcompany/agy. */
  workspace?: string;
}

const MCP_NAME = 'hugyourcompany';
// What the CLI needs from the bridge's environment; the rest stays out of the child. Its sign-in
// lives under HOME, so HOME is the person's own.
const PASSED_ENV = [
  'PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR',
  'GEMINI_API_KEY', 'AGY_ADC_AUTH', 'GOOGLE_APPLICATION_CREDENTIALS', 'SSL_CERT_FILE',
];

/** The bridge's own folder for the CLI: it runs there, with --cwd added, so nothing is written in --cwd. */
export function antigravityWorkspace(env: Env): string {
  return join(env.HOME || homedir(), '.hugyourcompany', 'agy');
}

/** `agy` on PATH, else where its installer puts it (~/.gemini/bin), which is not always on PATH. */
export function antigravityCommand(env: Env): string {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (dir && existsSync(join(dir, 'agy'))) return 'agy';
  }
  const installed = join(env.HOME || homedir(), '.gemini', 'bin', 'agy');
  return existsSync(installed) ? installed : 'agy';
}

/**
 * The settings the turn runs with, passed by --settings so nothing is saved. A tool with no rule is
 * denied without a word in headless mode, so the platform's tools are allowed by name. Read only
 * denies writing and the terminal; with edits the terminal runs sandboxed. An API key in the
 * environment needs modelProvider set, which the person's own settings would have said.
 */
export function antigravitySettings(allowEdits: boolean, env: Env): Record<string, unknown> {
  const settings: Record<string, unknown> = {
    permissions: {
      allow: [`mcp(${MCP_NAME}/*)`, ...(allowEdits ? ['write_file(*)', 'command(*)'] : [])],
      deny: allowEdits ? [] : ['write_file(*)', 'command(*)'],
    },
    enableTerminalSandbox: true,
    useG1Credits: false,
  };
  if (env.GEMINI_API_KEY) settings.modelProvider = 'gemini';
  return settings;
}

/**
 * The workspace's .agents/mcp_config.json: only the platform's server, which reads the key and the
 * run from the environment it inherits from `agy`. --settings takes no MCP servers.
 */
export function antigravityMcpConfig(mcpServer: AntigravityOptions['mcpServer']): Record<string, unknown> {
  return { mcpServers: { [MCP_NAME]: { command: mcpServer.command, args: mcpServer.args } } };
}

/** `agy` reading the prompt as one stream-json event on stdin, reading --cwd as an added folder. */
export function antigravityArgs(turn: StartTurn, cwd: string, settings: Record<string, unknown>): string[] {
  const args = [
    '--output-format', 'stream-json', '--input-format', 'stream-json', '--disable-slash-commands',
    '--add-dir', cwd,
    '--settings', JSON.stringify(settings),
  ];
  if (turn.model) args.push('--model', turn.model);
  if (turn.resume_session) args.push('--conversation', turn.resume_session);
  return args;
}

/**
 * The prompt as one stream-json user event. agy runs from the bridge's folder, so the turn says
 * which folder is the work: a relative path would otherwise land in the bridge's own.
 */
export function antigravityInput(prompt: string, cwd: string): string {
  const content = `${prompt}\n\nThe folder you work in is ${cwd}.`;
  return JSON.stringify({ event: 'user', message: { content } }) + '\n';
}

/** The child's environment: the few variables the CLI needs, and the key and run its MCP server inherits. */
export function antigravityEnv(env: Env, apiKey: string, apiUrl: string, runId: number): Env {
  const out = pickEnv(env, PASSED_ENV);
  // The bridge decides when the CLI changes, not the CLI's own updater, mid-turn.
  out.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  out.HUGYOURCOMPANY_API_KEY = apiKey;
  out.HUGYOURCOMPANY_API_URL = apiUrl;
  out.HUGYOURCOMPANY_RUN_ID = String(runId);
  return out;
}

/** Whether `agy` bills a key or Google Cloud rather than a Google account plan, from the bridge's environment. */
export function antigravityApiKeyInUse(env: Env): boolean {
  return !!env.GEMINI_API_KEY || env.AGY_ADC_AUTH === 'true';
}

export function antigravityVersion(command = 'agy'): Promise<string> {
  return cliVersion(command);
}

interface AgyUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
}

/** Reads `agy --output-format stream-json`: the init names the conversation, the result ends the turn. */
class AntigravityReader implements TurnReader {
  private model: string;
  private conversation = '';
  private result: Record<string, any> | null = null;

  constructor(model: string, private readonly apiKeyInUse: boolean) {
    this.model = model;
  }

  read(line: Record<string, any>): void {
    // The init carries conversation_id beside it, not in it.
    if (typeof line.conversation_id === 'string' && line.conversation_id) this.conversation = line.conversation_id;
    switch (line.event) {
      case 'init':
        if (!this.model && typeof line.init?.model === 'string') this.model = line.init.model;
        break;
      case 'step_update':
        if (typeof line.step_update?.conversation_id === 'string') this.conversation = line.step_update.conversation_id;
        break;
      case 'result':
        this.result = line.result ?? {};
        break;
    }
  }

  outcome(): { ok: boolean; error?: string; status: Partial<TurnStatus> } | null {
    const r = this.result;
    if (!r) return null;
    const u: AgyUsage = r.usage ?? {};
    const status: Partial<TurnStatus> = {
      session_id: (typeof r.conversation_id === 'string' && r.conversation_id) || this.conversation || undefined,
      result: typeof r.response === 'string' ? r.response : '',
      model: this.model,
      // The result's usage adds up the turn's steps. Thinking is already inside output_tokens
      // (total_tokens is input plus output), and cached reads are apart from input.
      usage: {
        input_tokens: u.input_tokens ?? 0,
        output_tokens: u.output_tokens ?? 0,
        cache_read_input_tokens: u.cache_read_tokens ?? 0,
        cache_creation_input_tokens: 0,
      },
      api_key_in_use: this.apiKeyInUse,
    };
    const ok = r.status === 'SUCCESS';
    // error is a plain string in a real failure; an object is read too, in case it changes.
    const error = ok ? undefined : r.error?.message || r.error || `the turn ended ${String(r.status ?? 'without a status').toLowerCase()}`;
    return { ok, error: typeof error === 'string' ? error : JSON.stringify(error), status };
  }
}

/** Runs one Antigravity CLI turn at a time, from the bridge's own folder, and reports it to the sink. */
export class AntigravityRunner extends CliRunner {
  private readonly workspace: string;

  constructor(private readonly agy: AntigravityOptions, sink: TurnSink) {
    super({ ...agy, command: agy.command ?? antigravityCommand(agy.env ?? process.env) }, sink, 'Antigravity CLI', 'agy');
    this.workspace = agy.workspace ?? antigravityWorkspace(agy.env ?? process.env);
    const dir = join(this.workspace, '.agents');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'mcp_config.json'), JSON.stringify(antigravityMcpConfig(agy.mcpServer), null, 2), { mode: 0o600 });
  }

  protected spawnCwd(): string {
    return this.workspace;
  }

  protected args(turn: StartTurn): string[] {
    return antigravityArgs(turn, this.agy.cwd, antigravitySettings(this.agy.allowEdits, this.agy.env ?? process.env));
  }

  protected stdin(turn: StartTurn): string {
    return antigravityInput(turn.prompt, this.agy.cwd);
  }

  protected childEnv(turn: StartTurn): Env {
    return antigravityEnv(this.agy.env ?? process.env, this.agy.apiKey, this.agy.apiUrl, turn.run_id);
  }

  protected reader(turn: StartTurn): TurnReader {
    return new AntigravityReader(turn.model, antigravityApiKeyInUse(this.agy.env ?? process.env));
  }
}
