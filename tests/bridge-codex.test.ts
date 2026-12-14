import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexRunner, codexArgs, codexEnv, codexLoginMode } from '../src/bridge/codex.js';
import { versionIn } from '../src/bridge/runner.js';
import type { StartTurn, TurnStatus } from '../src/bridge/connection.js';

// Built by hand from Codex's documented event schema; no real `codex exec --json` turn has been
// captured yet. Replace it with a capture when someone with Codex can make one.
const fixture = fileURLToPath(new URL('./fixtures/codex_stream.jsonl', import.meta.url));

// A stand-in for `codex`: it records how it was called, then replays the turn or fails it.
const FAKE_CODEX = `#!/usr/bin/env node
const fs = require('fs');
let prompt = '';
process.stdin.on('data', (d) => (prompt += d));
process.stdin.on('end', () => {
  fs.writeFileSync('call.json', JSON.stringify({ args: process.argv.slice(2), prompt, env: Object.keys(process.env).sort() }));
  const lines = fs.readFileSync(${JSON.stringify(fixture)}, 'utf8').split('\\n').filter(Boolean);
  if (prompt.startsWith('ok')) {
    for (const l of lines) process.stdout.write(l + '\\n');
    return;
  }
  process.stdout.write(lines[0] + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn.failed', error: { message: 'usage limit reached' } }) + '\\n');
  process.exit(1);
});
`;

const mcpServer = { command: '/usr/bin/node', args: ['/opt/mcp/dist/server.js', '--transport=stdio'] };

function setup(apiKeyInUse?: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-codex-'));
  const command = join(dir, 'codex');
  writeFileSync(command, FAKE_CODEX, { mode: 0o755 });
  const lines: Array<[number, string]> = [];
  const statuses: TurnStatus[] = [];
  const runner = new CodexRunner(
    {
      cwd: dir,
      allowEdits: false,
      apiKey: 'hya_secret',
      apiUrl: 'http://localhost:8000/api/v1',
      mcpServer,
      command,
      env: { PATH: process.env.PATH, HOME: '/home/raul', AWS_SECRET_ACCESS_KEY: 'nope', ANTHROPIC_API_KEY: 'nope' },
      apiKeyInUse: () => apiKeyInUse,
      killAfterMs: 200,
    },
    { sendLine: (runId, line) => lines.push([runId, line]), sendStatus: (s) => statuses.push(s) }
  );
  const call = () => JSON.parse(readFileSync(join(dir, 'call.json'), 'utf8'));
  return { dir, runner, lines, statuses, call };
}

const turn = (prompt: string, extra: Partial<StartTurn> = {}): StartTurn => ({
  run_id: 12, prompt, resume_session: '', model: '', ...extra,
});

async function eventually(check: () => boolean, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('args: exec with JSON lines, a read-only sandbox in --cwd, no user config, only the platform MCP server', () => {
  const args = codexArgs(turn('x'), '/work/repo', false, mcpServer);
  assert.deepEqual(args.slice(0, 11), [
    'exec', '--json', '--cd', '/work/repo', '--sandbox', 'read-only', '--ask-for-approval', 'never',
    '--skip-git-repo-check', '--ignore-user-config', '-c',
  ]);
  assert.ok(args.includes('mcp_servers.hugyourcompany.command="/usr/bin/node"'));
  assert.ok(args.includes('mcp_servers.hugyourcompany.args=["/opt/mcp/dist/server.js","--transport=stdio"]'));
  assert.ok(args.includes('mcp_servers.hugyourcompany.env_vars=["HUGYOURCOMPANY_API_KEY","HUGYOURCOMPANY_API_URL","HUGYOURCOMPANY_RUN_ID"]'));
  assert.ok(!args.some((a) => a.includes('hya_')), 'the key never goes on the command line');
  assert.equal(args.at(-1), '-', 'the prompt comes on stdin');
  assert.ok(!args.includes('--model'));
});

test('args: edits make the sandbox writable; a model and a session to resume go before the prompt', () => {
  const args = codexArgs(turn('x', { model: 'gpt-6.2-sol', resume_session: 'th_1' }), '/w', true, mcpServer);
  assert.equal(args[args.indexOf('--sandbox') + 1], 'workspace-write');
  assert.deepEqual(args.slice(-5), ['--model', 'gpt-6.2-sol', 'resume', 'th_1', '-']);
});

test('env: only what the CLI needs, plus the key and the run its MCP server inherits', () => {
  const env = codexEnv({ PATH: '/bin', CODEX_HOME: '/c', OPENAI_API_KEY: 'sk', ANTHROPIC_API_KEY: 'no', GITLAB_TOKEN: 'no' }, 'hya_k', 'http://x', 12);
  assert.deepEqual(env, {
    PATH: '/bin', CODEX_HOME: '/c', OPENAI_API_KEY: 'sk',
    HUGYOURCOMPANY_API_KEY: 'hya_k', HUGYOURCOMPANY_API_URL: 'http://x', HUGYOURCOMPANY_RUN_ID: '12',
  });
});

test('login status: an API key or a ChatGPT plan, and nothing when it says neither', () => {
  assert.equal(codexLoginMode('Logged in using an API key - sk-***'), true);
  assert.equal(codexLoginMode('Logged in using ChatGPT'), false);
  assert.equal(codexLoginMode('Not logged in'), undefined);
});

test('version: the word that looks like one', () => {
  assert.equal(versionIn('codex-cli 0.174.0\n'), '0.174.0');
  assert.equal(versionIn('2.1.305 (Claude Code)'), '2.1.305');
});

test('a turn sends every line and ends with the last message, the session and the usage with cached input apart', async (t) => {
  const { runner, lines, statuses, call } = setup(false);
  t.after(() => runner.dispose());
  runner.start(turn('ok: close the task', { model: 'gpt-6.2-sol' }));
  await eventually(() => statuses.length === 2);

  assert.deepEqual(statuses[0], { run_id: 12, status: 'started' });
  assert.equal(lines.length, 11);
  assert.deepEqual(statuses[1], {
    run_id: 12,
    status: 'finished',
    session_id: '0199a213-81c0-7800-8aa1-bbab2a035a53',
    result: "The build breaks on the TODO in pkg/a.go; I asked to close the task.",
    model: 'gpt-6.2-sol',
    usage: { input_tokens: 315, output_tokens: 122, cache_read_input_tokens: 24448, cache_creation_input_tokens: 0 },
    api_key_in_use: false,
  });

  const c = call();
  assert.equal(c.prompt, 'ok: close the task');
  assert.ok(!c.env.includes('AWS_SECRET_ACCESS_KEY') && !c.env.includes('ANTHROPIC_API_KEY'), 'the rest of the environment stays out');
  assert.ok(c.env.includes('HUGYOURCOMPANY_API_KEY'));
  assert.ok(c.env.includes('HUGYOURCOMPANY_RUN_ID'), 'the MCP server learns the run it works in');
});

test('a failed turn reports why', async (t) => {
  const { runner, statuses } = setup();
  t.after(() => runner.dispose());
  runner.start(turn('limit'));
  await eventually(() => statuses.length === 2);
  assert.equal(statuses[1].status, 'failed');
  assert.equal(statuses[1].error, 'usage limit reached');
  assert.equal(statuses[1].session_id, '0199a213-81c0-7800-8aa1-bbab2a035a53');
});
