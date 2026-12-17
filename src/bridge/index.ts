import { statSync } from 'node:fs';
import { hostname } from 'node:os';
import { BRIDGE_USAGE, parseBridgeArgs } from './args.js';
import { BridgeConnection } from './connection.js';
import { ClaudeCodeRunner, claudeCodeVersion } from './claude-code.js';
import { CodexRunner, codexApiKeyInUse, codexVersion } from './codex.js';
import { AntigravityRunner, antigravityApiKeyInUse, antigravityCommand, antigravityVersion } from './antigravity.js';
import type { CliRunner } from './runner.js';

/**
 * execArgv with each --import or --loader package made an absolute URL. The CLI starts the MCP
 * server from its own folder, where a bare name such as tsx would not resolve.
 */
export function loaderArgs(execArgv: string[], resolve: (name: string) => string = (n) => import.meta.resolve(n)): string[] {
  return execArgv.map((arg, i) => {
    const flag = execArgv[i - 1];
    if ((flag === '--import' || flag === '--loader') && !/^(\.|\/|file:|data:)/.test(arg)) {
      try {
        return resolve(arg);
      } catch {
        return arg;
      }
    }
    return arg;
  });
}

/**
 * `hugyourcompany-mcp bridge`: keeps this machine connected to the platform and runs the agent's
 * turns with the local Claude Code, Codex or Antigravity CLI. Resolves with the process exit code.
 */
export async function runBridge(argv: string[], server: { script: string; version: string }): Promise<number> {
  const log = (msg: string) => console.error(`[bridge] ${msg}`);
  const parsed = parseBridgeArgs(argv, process.env, { cwd: process.cwd(), hostname: hostname() });
  if ('help' in parsed) {
    console.log(BRIDGE_USAGE);
    return 0;
  }
  if ('error' in parsed) {
    console.error(`Error: ${parsed.error}\n\n${BRIDGE_USAGE}`);
    return 2;
  }
  const config = parsed.config;

  try {
    if (!statSync(config.cwd).isDirectory()) throw new Error();
  } catch {
    console.error(`Error: --cwd ${config.cwd} is not a directory`);
    return 2;
  }

  const codex = config.runtime === 'codex';
  const agy = config.runtime === 'antigravity';
  let runtimeVersion: string;
  try {
    runtimeVersion = codex ? await codexVersion() : agy ? await antigravityVersion(antigravityCommand(process.env)) : await claudeCodeVersion();
  } catch {
    console.error(
      codex
        ? 'Error: the `codex` command was not found; install Codex (npm i -g @openai/codex) and sign in first'
        : agy
          ? 'Error: the `agy` command was not found; install the Antigravity CLI (antigravity.google/download) and sign in first'
          : 'Error: the `claude` command was not found; install Claude Code and sign in first'
    );
    return 2;
  }
  // Codex does not say in its stream which it bills; its login status does, asked again each turn.
  let codexBillsKey = codex ? await codexApiKeyInUse(process.env) : undefined;

  let conn: BridgeConnection | null = null;
  const options = {
    cwd: config.cwd,
    allowEdits: config.allowEdits,
    apiKey: config.apiKey,
    apiUrl: config.apiUrl,
    // The same package, over stdio; execArgv keeps a loader such as tsx when run from source.
    mcpServer: { command: process.execPath, args: [...loaderArgs(process.execArgv), server.script, '--transport=stdio'] },
    log,
  };
  const sink = {
    sendLine: (runId: number, line: string) => conn?.sendLine(runId, line),
    sendStatus: (status: Parameters<BridgeConnection['sendStatus']>[0]) => conn?.sendStatus(status),
  };
  const runner: CliRunner = codex
    ? new CodexRunner({ ...options, apiKeyInUse: () => codexBillsKey }, sink)
    : agy
      ? new AntigravityRunner(options, sink)
      : new ClaudeCodeRunner(options, sink);

  conn = new BridgeConnection({
    url: config.wsUrl,
    apiKey: config.apiKey,
    agent: config.agent,
    // The CLI says which it bills at each turn's start; until then, a key in the environment says so.
    hello: {
      machine: config.machine,
      runtime: config.runtime,
      runtime_version: runtimeVersion,
      bridge_version: server.version,
      api_key_in_use: codex ? !!codexBillsKey : agy ? antigravityApiKeyInUse(process.env) : !!process.env.ANTHROPIC_API_KEY,
    },
    handlers: {
      onWelcome: (w) =>
        log(
          `connected as ${w.agent.name} from ${config.machine}; ${codex ? 'Codex (experimental)' : agy ? 'Antigravity CLI (experimental)' : 'Claude Code'} working in ${config.cwd}${config.allowEdits ? ' (edits allowed)' : ' (read only)'}`
        ),
      onStartTurn: (turn) => {
        runner.start(turn);
        if (codex) void codexApiKeyInUse(process.env).then((v) => (codexBillsKey = v));
      },
      onStopTurn: (f) => {
        log(`run ${f.run_id}: the platform stopped the turn (${f.reason})`);
        runner.stop();
      },
      onDisconnect: () => runner.stop(),
    },
    log,
  });

  const shutdown = () => {
    log('stopping');
    runner.stop();
    conn?.close();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  log(`connecting to ${config.wsUrl}`);
  const code = await conn.run();
  runner.dispose();
  return code;
}
