import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeCodeRunner, claudeCodeArgs, claudeCodeEnv } from '../src/bridge/claude-code.js';
import type { StartTurn, TurnStatus } from '../src/bridge/connection.js';

const fixture = fileURLToPath(new URL('./fixtures/claude_code_stream.jsonl', import.meta.url));

// A stand-in for `claude`: it records how it was called in its working directory, then acts as the
// prompt says — replays a real turn, dies without a result, or hangs until it is killed.
const FAKE_CLAUDE = `#!/usr/bin/env node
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
  if (prompt.startsWith('crash')) {
    process.stderr.write('Error: not logged in\\n');
    process.exit(3);
  }
  if (prompt.startsWith('stubborn')) process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
});
`;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'fake-claude-'));
  const command = join(dir, 'claude');
  writeFileSync(command, FAKE_CLAUDE, { mode: 0o755 });
  const lines: Array<[number, string]> = [];
  const statuses: TurnStatus[] = [];
  const runner = new ClaudeCodeRunner(
    {
      cwd: dir,
      allowEdits: false,
      apiKey: 'hya_secret',
      apiUrl: 'http://localhost:8000/api/v1',
      mcpServer: { command: '/usr/bin/node', args: ['/opt/mcp/dist/server.js', '--transport=stdio'] },
      command,
      env: { PATH: process.env.PATH, HOME: '/home/raul', AWS_SECRET_ACCESS_KEY: 'nope', GITLAB_TOKEN: 'nope' },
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

test('args: print mode with stream-json, restricted, only the platform and file reading', () => {
  const args = claudeCodeArgs(turn('x'), false, '/tmp/mcp.json');
  assert.deepEqual(args, [
    '-p', '--output-format', 'stream-json', '--verbose', '--restricted', '--strict-mcp-config',
    '--mcp-config', '/tmp/mcp.json', '--tools', 'Read,Glob,Grep', '--allowedTools', 'mcp__hugyourcompany,Read,Glob,Grep',
  ]);
  const edits = claudeCodeArgs(turn('x', { resume_session: 'sess-1', model: 'sonnet' }), true, '/tmp/mcp.json');
  assert.ok(edits.includes('Read,Glob,Grep,Edit,Write'));
  assert.deepEqual(edits.slice(-4), ['--resume', 'sess-1', '--model', 'sonnet']);
  assert.ok(!edits.join(' ').includes('Bash'));
});

test('env: only what the CLI needs, plus the key and the run its MCP server inherits', () => {
  const env = claudeCodeEnv({ PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: 'sk', GITLAB_TOKEN: 'x', HUGYOURCOMPANY_RUN_ID: '1' }, 'hya_k', 'https://p/api/v1', 12);
  assert.deepEqual(env, {
    PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: 'sk',
    HUGYOURCOMPANY_API_KEY: 'hya_k', HUGYOURCOMPANY_API_URL: 'https://p/api/v1', HUGYOURCOMPANY_RUN_ID: '12',
  });
});

test('a turn sends every line and ends with the result, its usage and the session', async (t) => {
  const { runner, lines, statuses, call } = setup();
  t.after(() => runner.dispose());
  runner.start(turn('ok: read nota.txt'));
  await eventually(() => statuses.length === 2);

  assert.deepEqual(statuses[0], { run_id: 12, status: 'started' });
  assert.equal(lines.length, 6);
  assert.ok(lines.every(([id]) => id === 12));
  assert.deepEqual(statuses[1], {
    run_id: 12,
    status: 'finished',
    session_id: '412c6c43-db98-4faa-98dc-24751e8179f7',
    result: 'linha de teste da bridge',
    model: 'claude-haiku-5-5',
    usage: { input_tokens: 4, output_tokens: 130, cache_read_input_tokens: 24105, cache_creation_input_tokens: 5677 },
    cost_usd: 0.0014418500000000002,
    api_key_in_use: false,
  });
  assert.equal(runner.busy, false);

  const c = call();
  assert.equal(c.prompt, 'ok: read nota.txt');
  assert.equal(c.args[c.args.indexOf('--mcp-config') + 1].endsWith('mcp.json'), true);
  assert.ok(!c.env.includes('AWS_SECRET_ACCESS_KEY') && !c.env.includes('GITLAB_TOKEN'), 'the rest of the environment stays out');
  assert.ok(c.env.includes('HUGYOURCOMPANY_API_KEY'));
  assert.ok(c.env.includes('HUGYOURCOMPANY_RUN_ID'), 'the MCP server learns the run it works in');
});

test('the MCP config names this package over stdio, without the key, readable only by its owner', (t) => {
  const { runner } = setup();
  t.after(() => runner.dispose());
  const path: string = (runner as any).configPath;
  const config = readFileSync(path, 'utf8');
  assert.deepEqual(JSON.parse(config), {
    mcpServers: { hugyourcompany: { type: 'stdio', command: '/usr/bin/node', args: ['/opt/mcp/dist/server.js', '--transport=stdio'] } },
  });
  assert.ok(!config.includes('hya_'));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  runner.dispose();
  assert.equal(existsSync(path), false, 'dispose removes it');
});

test('a CLI that exits without a result fails the turn with what it said', async (t) => {
  const { runner, statuses } = setup();
  t.after(() => runner.dispose());
  runner.start(turn('crash'));
  await eventually(() => statuses.length === 2);
  assert.equal(statuses[1].status, 'failed');
  assert.equal(statuses[1].error, 'Error: not logged in');
});

test('stopping kills the CLI, then forcibly, and reports nothing', async (t) => {
  const { runner, statuses, lines } = setup();
  t.after(() => runner.dispose());
  runner.start(turn('stubborn'));
  await eventually(() => lines.length === 1);
  runner.stop();
  await eventually(() => !runner.busy);
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(statuses.map((s) => s.status), ['started']);
});

test('a missing command fails the turn', async (t) => {
  const { runner, statuses } = setup();
  t.after(() => runner.dispose());
  (runner as any).opts.command = '/nonexistent/claude';
  runner.start(turn('ok'));
  await eventually(() => statuses.length === 2);
  assert.equal(statuses[1].status, 'failed');
  assert.match(statuses[1].error!, /ENOENT/);
});
