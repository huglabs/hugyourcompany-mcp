import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { createStreamableHTTPTransport } from '../src/transports/http.js';

delete process.env.SKIP_AUTH;
delete process.env.MCP_DEV_API_KEYS;
process.env.MCP_INTERNAL_SERVICE_KEY = 'test-service-key';

type Backend = { status: number; body: unknown };
let backendReply: Backend;

let backend: http.Server;
let mcp: http.Server;
let mcpUrl: string;

const port = (s: http.Server) => (s.address() as AddressInfo).port;

before(async () => {
  backend = http.createServer((_req, res) => {
    res.writeHead(backendReply.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(backendReply.body));
  });
  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));

  const { app } = createStreamableHTTPTransport(
    { port: 0, apiBaseUrl: `http://127.0.0.1:${port(backend)}` },
    () => new Server({ name: 'test', version: '0' }, { capabilities: { tools: {} } })
  );
  mcp = http.createServer(app);
  await new Promise<void>((r) => mcp.listen(0, '127.0.0.1', r));
  mcpUrl = `http://127.0.0.1:${port(mcp)}/mcp`;
});

after(() => {
  backend.close();
  mcp.close();
  mcp.closeAllConnections();
  backend.closeAllConnections();
});

const initialize = (headers: Record<string, string> = {}) =>
  fetch(mcpUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test', version: '0' },
      },
    }),
  });

const bearer = { Authorization: 'Bearer hyd_sk_test' };

test('sem header Authorization responde 401 com WWW-Authenticate', async () => {
  const res = await initialize();
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('www-authenticate'), 'Bearer');
});

test('401 do backend (segredo de serviço errado) vira 503 sem detalhes internos', async () => {
  backendReply = { status: 401, body: { error: 'unauthorized' } };
  const res = await initialize(bearer);
  assert.equal(res.status, 503);
  const text = await res.text();
  assert.match(text, /Authentication service unavailable/);
  assert.doesNotMatch(text, /MCP_INTERNAL_SERVICE_KEY|127\.0\.0\.1/);
});

test('valid:false do backend vira 401 com o motivo', async () => {
  backendReply = { status: 200, body: { valid: false, error: 'token expired' } };
  const res = await initialize(bearer);
  assert.equal(res.status, 401);
  assert.match(await res.text(), /token expired/);
});

test('valid:true permite initialize', async () => {
  backendReply = {
    status: 200,
    body: { valid: true, user_id: 1, team_id: 1, organization_id: 1, scopes: ['*'] },
  };
  const res = await initialize(bearer);
  assert.equal(res.status, 200);
  assert.ok(res.headers.get('mcp-session-id'));
  await res.body?.cancel();
});
