import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AntigravityRunner, antigravityArgs, antigravityCommand, antigravityEnv, antigravityInput, antigravitySettings,
  antigravityWorkspace,
} from '../src/bridge/antigravity.js';
import type { StartTurn, TurnStatus } from '../src/bridge/connection.js';

// A real `agy` 1.5.31 turn, captured on 2026-12-16 with its paths made generic: it reads a file of
// the added folder, is denied a write, calls a test MCP server's echo tool, and answers.
const fixture = fileURLToPath(new URL('./fixtures/antigravity_stream.jsonl', import.meta.url));

// A stand-in for `agy`: it records how it was called, then replays the turn or fails it as a real
// failed sign-in does (error as a plain string, exit 1).
const FAKE_AGY = `#!/usr/bin/env node
const fs = require('fs');
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify('CALL')}, JSON.stringify({ args: process.argv.slice(2), input, env: process.env, cwd: process.cwd() }));
  const lines = fs.readFileSync(${JSON.stringify(fixture)}, 'utf8').split('\\n').filter(Boolean);
  const prompt = JSON.parse(input).message.content;
  if (prompt.startsWith('ok')) {
    for (const l of lines) process.stdout.write(l + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'authentication failed or timed out', usage: {}, finished_reason: 'error' } }) + '\\n');
  process.exit(1);
});
`;

const mcpServer = { command: '/usr/bin/node', args: ['/opt/mcp/dist/server.js', '--transport=stdio'] };

function setup(env: Record<string, string | undefined> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-agy-'));
  const command = join(dir, 'agy');
  const callFile = join(dir, 'call.json');
  writeFileSync(command, FAKE_AGY.replace(JSON.stringify('CALL'), JSON.stringify(callFile)), { mode: 0o755 });
  const workspace = join(dir, 'ws');
  const cwd = join(dir, 'repo');
  mkdirSync(cwd);
  const lines: Array<[number, string]> = [];
  const statuses: TurnStatus[] = [];
  const runner = new AntigravityRunner(
    {
      cwd,
      allowEdits: false,
      apiKey: 'hya_secret',
      apiUrl: 'http://localhost:8000/api/v1',
      mcpServer,
      command,
      workspace,
      env: { PATH: process.env.PATH, HOME: '/home/raul', AWS_SECRET_ACCESS_KEY: 'nope', ...env },
      killAfterMs: 200,
    },
    { sendLine: (runId, line) => lines.push([runId, line]), sendStatus: (s) => statuses.push(s) }
  );
  const call = () => JSON.parse(readFileSync(callFile, 'utf8'));
  return { dir, cwd, workspace, runner, lines, statuses, call };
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

test('args: stream-json both ways, --cwd as an added folder, the settings for this session; a model and a conversation when given', () => {
  const settings = antigravitySettings(false, {});
  const args = antigravityArgs(turn('x'), '/work/repo', settings);
  assert.deepEqual(args, [
    '--output-format', 'stream-json', '--input-format', 'stream-json', '--disable-slash-commands',
    '--add-dir', '/work/repo', '--settings', JSON.stringify(settings),
  ]);
  assert.ok(!args.some((a) => a.includes('hya_')), 'the key never goes on the command line');
  const resumed = antigravityArgs(turn('x', { model: 'gemini-3.5-pro', resume_session: '275d' }), '/w', settings);
  assert.deepEqual(resumed.slice(-4), ['--model', 'gemini-3.5-pro', '--conversation', '275d']);
});

test('input: the prompt as one user event naming the work folder, ended by a newline', () => {
  assert.equal(
    antigravityInput('hi "there"', '/work/repo'),
    '{"event":"user","message":{"content":"hi \\"there\\"\\n\\nThe folder you work in is /work/repo."}}\n'
  );
});

test('settings: only keys --settings takes; the platform tools allowed, read only denies writes and the terminal', () => {
  const ro = antigravitySettings(false, {}) as any;
  assert.deepEqual(Object.keys(ro).sort(), ['enableTerminalSandbox', 'permissions', 'useG1Credits']);
  assert.deepEqual(ro.permissions, { allow: ['mcp(hugyourcompany/*)'], deny: ['write_file(*)', 'command(*)'] });
  assert.equal(ro.useG1Credits, false, 'never spends paid credits past the plan');
  const rw = antigravitySettings(true, { GEMINI_API_KEY: 'k' }) as any;
  assert.deepEqual(rw.permissions, { allow: ['mcp(hugyourcompany/*)', 'write_file(*)', 'command(*)'], deny: [] });
  assert.equal(rw.modelProvider, 'gemini', 'a key in the environment needs the provider the person set');
});

test('env: the person\'s HOME, where the sign-in lives, and the key and the run its MCP server inherits', () => {
  const env = antigravityEnv(
    { PATH: '/bin', HOME: '/home/raul', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/bus', ANTHROPIC_API_KEY: 'no' },
    'hya_k', 'http://x', 12
  );
  assert.deepEqual(env, {
    PATH: '/bin', HOME: '/home/raul', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/bus',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    HUGYOURCOMPANY_API_KEY: 'hya_k', HUGYOURCOMPANY_API_URL: 'http://x', HUGYOURCOMPANY_RUN_ID: '12',
  });
  assert.equal(antigravityWorkspace({ HOME: '/home/raul' }), '/home/raul/.hugyourcompany/agy');
});

test('command: agy on PATH, else the installer\'s ~/.gemini/bin', () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-home-'));
  assert.equal(antigravityCommand({ PATH: '/nowhere', HOME: home }), 'agy');
  mkdirSync(join(home, '.gemini', 'bin'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'bin', 'agy'), '');
  assert.equal(antigravityCommand({ PATH: '/nowhere', HOME: home }), join(home, '.gemini', 'bin', 'agy'));
});

test('the runner keeps its MCP config in its own folder, not in --cwd, and it holds no key', (t) => {
  const { cwd, workspace, runner } = setup();
  t.after(() => runner.dispose());
  const mcp = JSON.parse(readFileSync(join(workspace, '.agents', 'mcp_config.json'), 'utf8'));
  assert.deepEqual(mcp, { mcpServers: { hugyourcompany: mcpServer } });
  assert.ok(!JSON.stringify(mcp).includes('hya_'));
  assert.ok(!existsSync(join(cwd, '.agents')), 'nothing is written in the person\'s folder');
});

test('a turn runs from the bridge folder, sends every line, and ends with the response, the conversation and the usage', async (t) => {
  const { runner, lines, statuses, call, cwd, workspace } = setup();
  t.after(() => runner.dispose());
  runner.start(turn('ok: read the notes', { model: 'gemini-3.5-pro' }));
  await eventually(() => statuses.length === 2);

  assert.deepEqual(statuses[0], { run_id: 12, status: 'started' });
  assert.equal(lines.length, 16);
  const done = statuses[1];
  assert.equal(done.status, 'finished');
  assert.equal(done.session_id, '275d8d4a-d8a4-4746-94b2-b350a61f3fab');
  assert.match(done.result ?? '', /primeira linha do projeto/);
  assert.equal(done.model, 'gemini-3.5-pro');
  assert.deepEqual(done.usage, { input_tokens: 16904, output_tokens: 1126, cache_read_input_tokens: 19444, cache_creation_input_tokens: 0 },
    'thinking is already inside output_tokens');
  assert.equal(done.api_key_in_use, false);

  const c = call();
  assert.equal(c.cwd, workspace);
  assert.equal(c.args[c.args.indexOf('--add-dir') + 1], cwd);
  assert.deepEqual(JSON.parse(c.input), { event: 'user', message: { content: `ok: read the notes\n\nThe folder you work in is ${cwd}.` } });
  assert.equal(c.env.HOME, '/home/raul');
  assert.equal(c.env.AWS_SECRET_ACCESS_KEY, undefined, 'the rest of the environment stays out');
  assert.equal(c.env.HUGYOURCOMPANY_RUN_ID, '12', 'the MCP server learns the run it works in');
});

test('a failed sign-in ends the turn with the CLI\'s own words, and a key in the environment says so', async (t) => {
  const { runner, statuses } = setup({ GEMINI_API_KEY: 'k' });
  t.after(() => runner.dispose());
  runner.start(turn('no login'));
  await eventually(() => statuses.length === 2);
  assert.equal(statuses[1].status, 'failed');
  assert.equal(statuses[1].error, 'authentication failed or timed out');
  assert.equal(statuses[1].api_key_in_use, true);
});

test('loader: a bare --import or --loader package becomes an absolute URL, so the MCP child starts from any folder', async () => {
  const { loaderArgs } = await import('../src/bridge/index.js');
  const resolve = (n: string) => `file:///opt/mcp/node_modules/${n}/loader.mjs`;
  assert.deepEqual(
    loaderArgs(['--import', 'tsx', '--loader', './local.mjs', '--max-old-space-size=4096'], resolve),
    ['--import', 'file:///opt/mcp/node_modules/tsx/loader.mjs', '--loader', './local.mjs', '--max-old-space-size=4096']
  );
  assert.deepEqual(loaderArgs([], resolve), []);
});
