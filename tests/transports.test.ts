import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../src/transports/${name}`, import.meta.url)), 'utf8');

test('http.ts does not import ./sse', () => {
  assert.doesNotMatch(read('http.ts'), /from\s+['"]\.\/sse/);
});

test('http.ts and sse.ts take auth from ./auth.js', () => {
  assert.match(read('http.ts'), /from\s+['"]\.\/auth\.js['"]/);
  assert.match(read('sse.ts'), /from\s+['"]\.\/auth\.js['"]/);
});

test('sse.ts no longer defines the auth and CORS helpers', () => {
  const sse = read('sse.ts');
  for (const name of ['authMiddleware', 'corsMiddleware', 'extractToken', 'parseCorsOrigins', 'sessionBelongsTo', 'validateToken']) {
    assert.doesNotMatch(sse, new RegExp(`(function|const)\\s+${name}\\b`), name);
  }
});

test('auth.ts exports the shared helpers', async () => {
  const auth = await import('../src/transports/auth.js');
  for (const name of ['authMiddleware', 'corsMiddleware', 'extractToken', 'parseCorsOrigins', 'sessionBelongsTo']) {
    assert.equal(typeof (auth as Record<string, unknown>)[name], 'function', name);
  }
});

test('extractToken reads only Bearer credentials', async () => {
  const { extractToken } = await import('../src/transports/auth.js');
  assert.equal(extractToken({ headers: { authorization: 'Bearer abc' } } as never), 'abc');
  assert.equal(extractToken({ headers: { authorization: 'Basic abc' } } as never), null);
  assert.equal(extractToken({ headers: {} } as never), null);
});

test('corsMiddleware echoes allowed origins and withholds disallowed ones', async () => {
  const { corsMiddleware } = await import('../src/transports/auth.js');
  const run = (origin: string) => {
    const headers: Record<string, string> = {};
    const res = { setHeader: (k: string, v: string) => (headers[k] = v), status: () => res, end: () => undefined };
    corsMiddleware(['https://ok.example'])({ headers: { origin }, method: 'GET' } as never, res as never, () => undefined);
    return headers;
  };
  assert.equal(run('https://ok.example')['Access-Control-Allow-Origin'], 'https://ok.example');
  assert.equal(run('https://evil.example')['Access-Control-Allow-Origin'], undefined);
});

test('sessionBelongsTo requires matching user and team', async () => {
  const { sessionBelongsTo } = await import('../src/transports/auth.js');
  assert.equal(sessionBelongsTo({ userId: 'u', teamId: 1 }, { userId: 'u', teamId: 1 }), true);
  assert.equal(sessionBelongsTo({ userId: 'u', teamId: 1 }, { userId: 'u', teamId: 2 }), false);
});

test('sse.ts is marked deprecated', () => {
  assert.match(read('sse.ts').slice(0, 600), /@deprecated/);
});

test('http.ts is not marked deprecated', () => {
  assert.doesNotMatch(read('http.ts').slice(0, 600), /@deprecated/);
});

test('JSON body limit is one named constant used by both transports', async () => {
  const { MAX_JSON_BODY } = await import('../src/transports/auth.js');
  assert.equal(MAX_JSON_BODY, '1mb');
  for (const name of ['http.ts', 'sse.ts']) {
    assert.match(read(name), /express\.json\(\{\s*limit:\s*MAX_JSON_BODY\s*\}\)/, name);
    assert.doesNotMatch(read(name), /express\.json\(\)/, name);
  }
});

test('both transports accept a 500kb JSON body and reject a 2mb one with 413', async () => {
  const http = await import('node:http');
  const { handleMCPMessage, createMcpServer } = await import('../src/server.js');
  const { createSSETransport } = await import('../src/transports/sse.js');
  const { createStreamableHTTPTransport } = await import('../src/transports/http.js');
  const cfg = { port: 0, apiBaseUrl: 'http://127.0.0.1:1' };
  const targets = [
    { app: createStreamableHTTPTransport(cfg, (c, t) => createMcpServer(c, t)).app, path: '/mcp' },
    { app: createSSETransport(cfg, handleMCPMessage).app, path: '/messages' },
  ];
  for (const { app, path } of targets) {
    const srv = http.createServer(app);
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}${path}`;
    const post = (size: number) =>
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pad: 'x'.repeat(size) }),
      });
    try {
      assert.notEqual((await post(500_000)).status, 413, `${path} 500kb`);
      assert.equal((await post(2_000_000)).status, 413, `${path} 2mb`);
    } finally {
      srv.close();
      srv.closeAllConnections();
    }
  }
});

test('reported server version equals package.json on every path', async () => {
  const pkg = JSON.parse(
    readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')
  ) as { version: string };
  const { SERVER_VERSION, handleMCPMessage } = await import('../src/server.js');
  assert.equal(SERVER_VERSION, pkg.version);
  const ctx = { userId: 1, teamId: 1, organizationId: 1, sessionId: 's' } as never;
  const res = (await handleMCPMessage(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
    ctx
  )) as { result: { serverInfo: { version: string } } };
  assert.equal(res.result.serverInfo.version, pkg.version);
  const src = readFileSync(fileURLToPath(new URL('../src/server.ts', import.meta.url)), 'utf8');
  assert.doesNotMatch(src, /version:\s*'\d+\.\d+\.\d+'/);
  assert.doesNotMatch(src, /Server v\d+\.\d+\.\d+/);
});

test('README states the single-replica / sticky-session constraint', () => {
  const readme = readFileSync(fileURLToPath(new URL('../README.md', import.meta.url)), 'utf8');
  assert.match(readme, /single replica/i);
  assert.match(readme, /sticky/i);
});
