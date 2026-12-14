import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { HugYourCompanyClient } from '../src/client.js';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function fakeBackend(status: number, body: string | null) {
  const calls: { url: string; method: string }[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method ?? 'GET' });
    return new Response(body, { status });
  }) as typeof fetch;
  return calls;
}

const client = () => new HugYourCompanyClient('key', 'http://backend.test/api/v1');

test('204 returns ok instead of throwing', async () => {
  const calls = fakeBackend(204, null);
  assert.deepEqual(await client().send('DELETE', '/webhooks/1'), { ok: true });
  assert.equal(calls[0].method, 'DELETE');
});

test('204 on POST returns ok', async () => {
  fakeBackend(204, null);
  assert.deepEqual(await client().send('POST', '/sessions/1/rate', { rating: 5 }), { ok: true });
});

test('200 with an empty body returns ok', async () => {
  fakeBackend(200, '');
  assert.deepEqual(await client().send('DELETE', '/documents/3'), { ok: true });
  assert.deepEqual(await client().get('/anything'), { ok: true });
});

test('a JSON success body is still parsed', async () => {
  fakeBackend(200, JSON.stringify({ id: 7, title: 'x' }));
  assert.deepEqual(await client().get('/tasks/7'), { id: 7, title: 'x' });
  fakeBackend(201, JSON.stringify([1, 2]));
  assert.deepEqual(await client().send('POST', '/tasks', {}), [1, 2]);
});

test('errors still throw, with or without a body', async () => {
  fakeBackend(403, JSON.stringify({ error: { message: 'forbidden' } }));
  await assert.rejects(client().send('DELETE', '/conversations/1'), /API Error: 403 - forbidden/);
  fakeBackend(500, '');
  await assert.rejects(client().get('/x'), /API Error: 500/);
});

function headerCapture() {
  const headers: Headers[] = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    headers.push(new Headers(init?.headers));
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  return headers;
}

test('inside a run, every request names it in X-HYC-Run', async () => {
  const headers = headerCapture();
  const inRun = new HugYourCompanyClient('key', 'http://backend.test/api/v1', '42');
  await inRun.get('/agents/runs/current');
  await inRun.send('POST', '/agents/runs/current/ask', { mode: 'question', question: 'q' });
  assert.deepEqual(headers.map((h) => h.get('X-HYC-Run')), ['42', '42']);
  assert.equal(headers[0].get('Authorization'), 'Bearer key');
});

test('outside a run, no X-HYC-Run header goes out', async () => {
  const headers = headerCapture();
  await client().get('/agents/me');
  await new HugYourCompanyClient('key', 'http://backend.test/api/v1', '  ').get('/agents/me');
  assert.deepEqual(headers.map((h) => h.get('X-HYC-Run')), [null, null]);
});
