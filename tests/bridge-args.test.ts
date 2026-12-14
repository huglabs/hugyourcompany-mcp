import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseBridgeArgs, bridgeSocketUrl } from '../src/bridge/args.js';

const defaults = { cwd: '/home/raul/work', hostname: 'laptop-raul' };
const env = { HUGYOURCOMPANY_API_KEY: 'hya_secret' };

function config(argv: string[], e: Record<string, string | undefined> = env) {
  const r = parseBridgeArgs(argv, e, defaults);
  assert.ok('config' in r, JSON.stringify(r));
  return r.config;
}

function error(argv: string[], e: Record<string, string | undefined> = env) {
  const r = parseBridgeArgs(argv, e, defaults);
  assert.ok('error' in r, JSON.stringify(r));
  return r.error;
}

test('defaults: Claude Code, the current directory, the hostname, read only', () => {
  const c = config([]);
  assert.equal(c.runtime, 'claude-code');
  assert.equal(c.cwd, '/home/raul/work');
  assert.equal(c.machine, 'laptop-raul');
  assert.equal(c.allowEdits, false);
  assert.equal(c.apiKey, 'hya_secret');
  assert.equal(c.wsUrl, 'wss://hugyc.io/api/v1/agents/bridge/ws');
});

test('flags override the defaults and a relative --cwd is resolved', () => {
  const c = config(['--agent', 'ana', '--cwd', 'repo', '--machine', 'ops-mini', '--allow-edits']);
  assert.equal(c.agent, 'ana');
  assert.equal(c.cwd, '/home/raul/work/repo');
  assert.equal(c.machine, 'ops-mini');
  assert.equal(c.allowEdits, true);
});

test('--token is taken over the environment', () => {
  assert.equal(config(['--token', 'hya_flag']).apiKey, 'hya_flag');
});

test('without a key the command refuses to start', () => {
  assert.match(error([], {}), /HUGYOURCOMPANY_API_KEY/);
});

test('Claude Code and Codex run; Gemini not yet, and unknown flags are refused', () => {
  assert.match(error(['--runtime', 'gemini']), /not supported yet/);
  assert.match(error(['--bash']), /Unknown option/);
});

test('the socket sits next to the API, and plain http only reaches this machine', () => {
  assert.equal(bridgeSocketUrl('https://app.example.com/api/v1/'), 'wss://app.example.com/api/v1/agents/bridge/ws');
  assert.equal(
    config([], { ...env, HUGYOURCOMPANY_API_URL: 'http://localhost:8000/api/v1' }).wsUrl,
    'ws://localhost:8000/api/v1/agents/bridge/ws'
  );
  assert.match(error([], { ...env, HUGYOURCOMPANY_API_URL: 'http://platform.example.com/api/v1' }), /plain http/);
  assert.match(error([], { ...env, HUGYOURCOMPANY_API_URL: 'not a url' }), /not a URL/);
});

test('--help asks for the usage', () => {
  assert.deepEqual(parseBridgeArgs(['-h'], {}, defaults), { help: true });
});
