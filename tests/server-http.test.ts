import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

delete process.env.SKIP_AUTH;
delete process.env.MCP_DEV_API_KEYS;
process.env.MCP_INTERNAL_SERVICE_KEY = 'test-service-key';

let keyScopes: string[] = ['docs:read'];
let backend: http.Server;
let mcp: http.Server;
let mcpUrl: string;
let toolCount = 0;
let backendUrls: string[] = [];
let dataBody: unknown;

const port = (s: http.Server) => (s.address() as AddressInfo).port;

before(async () => {
  backend = http.createServer((req, res) => {
    backendUrls.push(req.url ?? '');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const isData = dataBody !== undefined && !(req.url ?? '').includes('validate') && !(req.url ?? '').startsWith('/internal/');
    res.end(
      JSON.stringify(
        isData
          ? dataBody
          : { valid: true, user_id: 1, team_id: 1, organization_id: 1, scopes: keyScopes }
      )
    );
  });
  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));

  process.env.HUGYOURCOMPANY_API_URL = `http://127.0.0.1:${port(backend)}`;
  const { createMcpServer, tools } = await import('../src/server.js');
  const { createStreamableHTTPTransport } = await import('../src/transports/http.js');
  toolCount = tools.length;

  const { app } = createStreamableHTTPTransport(
    { port: 0, apiBaseUrl: process.env.HUGYOURCOMPANY_API_URL },
    (context, viewerToken) => createMcpServer(context, viewerToken)
  );
  mcp = http.createServer(app);
  await new Promise<void>((r) => mcp.listen(0, '127.0.0.1', r));
  mcpUrl = `http://127.0.0.1:${port(mcp)}/mcp`;
});

after(() => {
  mcp.close();
  backend.close();
  mcp.closeAllConnections();
  backend.closeAllConnections();
});

async function listToolNames(scopes: string[]): Promise<string[]> {
  keyScopes = scopes;
  const client = new Client({ name: 'test', version: '0' });
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: { headers: { Authorization: 'Bearer hyd_sk_test' } },
  });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    return tools.map((t) => t.name);
  } finally {
    await client.close();
  }
}

test('tools/list with only docs:read returns only covered tools', async () => {
  const listed = await listToolNames(['docs:read']);
  assert.ok(listed.includes('get_document'));
  assert.ok(listed.includes('list_documents'));
  assert.ok(!listed.includes('create_document'));
  assert.ok(!listed.includes('list_tasks'));
  assert.ok(!listed.includes('delete_webhook'));
  assert.ok(listed.length < toolCount);
});

test('tools/list over HTTP shows whoami to a key whose scopes cover no other tool, and hides list_org_members', async () => {
  const listed = await listToolNames(['unrelated:scope']);
  assert.deepEqual(listed, ['whoami']);
  assert.ok((await listToolNames(['orgs:read'])).includes('list_org_members'));
});

test('tools/list with docs:read returns exactly the tools whose requirement list covers docs:read', async () => {
  const { TOOL_SCOPE_REQUIREMENTS, ALL_OF, AUTHENTICATED_ONLY } = await import('../src/utils/scope-enforcement.js');
  const expected = Object.entries(TOOL_SCOPE_REQUIREMENTS as Record<string, string[]>)
    .filter(([name, required]) => (required.includes('docs:read') && !(name in ALL_OF)) || AUTHENTICATED_ONLY.includes(name))
    .map(([name]) => name)
    .sort();
  const listed = (await listToolNames(['docs:read'])).sort();
  assert.ok(expected.length > 0);
  assert.deepEqual(listed, expected);
});

test('SSE tools/list with docs:read hides out-of-scope tools', async () => {
  keyScopes = ['docs:read'];
  const { handleMCPMessage } = await import('../src/server.js');
  const { createSSETransport } = await import('../src/transports/sse.js');
  const { app } = createSSETransport(
    { port: 0, apiBaseUrl: process.env.HUGYOURCOMPANY_API_URL as string },
    handleMCPMessage
  );
  const sse = http.createServer(app);
  await new Promise<void>((r) => sse.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${port(sse)}`;
  const auth = { Authorization: 'Bearer hyd_sk_test' };
  const abort = new AbortController();
  try {
    const stream = await fetch(`${base}/sse`, { headers: auth, signal: abort.signal });
    const sessionId = stream.headers.get('x-session-id') as string;
    assert.ok(sessionId);

    const post = await fetch(`${base}/messages`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json', 'X-Session-ID': sessionId },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(post.status, 202);

    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let payload: { result: { tools: { name: string }[] } } | undefined;
    while (!payload) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const m = buffer.match(/event: message\ndata: (.*)\n\n/);
      if (m) payload = JSON.parse(m[1]);
    }
    assert.ok(payload, 'no message event received');
    const listed = payload.result.tools.map((t) => t.name);
    assert.ok(listed.includes('get_document'));
    assert.ok(!listed.includes('create_document'));
    assert.ok(listed.length < toolCount);
  } finally {
    abort.abort();
    sse.close();
    sse.closeAllConnections();
  }
});

test('tools/list with * returns every tool', async () => {
  const listed = await listToolNames(['*']);
  assert.equal(listed.length, toolCount);
});

async function callTool(name: string, args: Record<string, unknown>, scopes: string[] = ['*']) {
  keyScopes = scopes;
  const client = new Client({ name: 'test', version: '0' });
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: { headers: { Authorization: 'Bearer hyd_sk_test' } },
  });
  await client.connect(transport);
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
  }
}

const text = (r: { content?: unknown }) =>
  ((r.content as { text: string }[])[0] as { text: string }).text;

test('invalid arguments return isError and the backend gets no request', async () => {
  const warm = await callTool('get_document', { id: 'warmup' });
  assert.ok(warm);
  backendUrls = [];
  const result = await callTool('get_document', { id: 5 });
  assert.equal(result.isError, true);
  assert.match(text(result), /^Invalid arguments: id: /);
  assert.deepEqual(
    backendUrls.filter((u) => !u.includes('validate')),
    []
  );
});

test('get_task with { id: "x" } returns isError naming id and the backend gets only token validation', async () => {
  const { tools } = await import('../src/server.js');
  const { toolsForScopes } = await import('../src/utils/scope-enforcement.js');
  const scoped = toolsForScopes(tools, ['tasks:read']).map((t) => t.name);
  assert.ok(scoped.includes('get_task'));

  const warm = await callTool('get_task', { id: 1 }, ['tasks:read']);
  assert.ok(warm);
  backendUrls = [];
  const result = await callTool('get_task', { id: 'x' }, ['tasks:read']);
  assert.equal(result.isError, true);
  assert.match(text(result), /^Invalid arguments: id: /);
  assert.doesNotMatch(text(result), /scope/i);
  assert.deepEqual(
    backendUrls.filter((u) => !u.includes('validate')),
    []
  );
});

test('missing required argument returns isError naming the field', async () => {
  backendUrls = [];
  const result = await callTool('get_document', {});
  assert.equal(result.isError, true);
  assert.match(text(result), /^Invalid arguments: id: /);
  assert.deepEqual(
    backendUrls.filter((u) => !u.includes('validate')),
    []
  );
});

test('valid arguments still reach the backend', async () => {
  backendUrls = [];
  const result = await callTool('get_document', { id: 'doc-1' });
  assert.ok(!text(result).startsWith('Invalid arguments'));
  assert.ok(backendUrls.some((u) => u.startsWith('/internal/permissions/check')));
});

test('SSE path rejects invalid arguments before the backend', async () => {
  keyScopes = ['*'];
  const { handleMCPMessage } = await import('../src/server.js');
  const { createSSETransport } = await import('../src/transports/sse.js');
  const { app } = createSSETransport(
    { port: 0, apiBaseUrl: process.env.HUGYOURCOMPANY_API_URL as string },
    handleMCPMessage
  );
  const sse = http.createServer(app);
  await new Promise<void>((r) => sse.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${port(sse)}`;
  const auth = { Authorization: 'Bearer hyd_sk_test' };
  const abort = new AbortController();
  try {
    const stream = await fetch(`${base}/sse`, { headers: auth, signal: abort.signal });
    const sessionId = stream.headers.get('x-session-id') as string;
    backendUrls = [];
    await fetch(`${base}/messages`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json', 'X-Session-ID': sessionId },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'get_document', arguments: { id: 5 } },
      }),
    });
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let payload: { result: { isError?: boolean; content: { text: string }[] } } | undefined;
    while (!payload) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const m = buffer.match(/event: message\ndata: (.*)\n\n/);
      if (m) payload = JSON.parse(m[1]);
    }
    assert.ok(payload, 'no message event received');
    assert.equal(payload.result.isError, true);
    assert.match(payload.result.content[0].text, /^Invalid arguments: id: /);
    assert.deepEqual(
      backendUrls.filter((u) => !u.includes('validate')),
      []
    );
  } finally {
    abort.abort();
    sse.close();
    sse.closeAllConnections();
  }
});

test('object result carries text and structuredContent', async () => {
  dataBody = { items: [{ id: 7, title: 'Ship it' }], total: 1 };
  try {
    const result = await callTool('list_tasks', {});
    assert.notEqual(result.isError, true);
    assert.deepEqual(result.structuredContent, dataBody);
    assert.deepEqual(JSON.parse(text(result)), result.structuredContent);
  } finally {
    dataBody = undefined;
  }
});

test('array result over HTTP is wrapped as {result} and agrees with the text', async () => {
  dataBody = [{ id: 1 }, { id: 2 }];
  try {
    const result = await callTool('list_tasks', {});
    assert.deepEqual(result.structuredContent, { result: dataBody });
    assert.deepEqual(JSON.parse(text(result)), dataBody);
  } finally {
    dataBody = undefined;
  }
});

test('structuredContent is redacted like the text over HTTP', async () => {
  dataBody = { note: 'key hyd_sk_abcdef123456 leaked' };
  try {
    const result = await callTool('list_tasks', {});
    assert.doesNotMatch(text(result), /hyd_sk_abcdef123456/);
    assert.doesNotMatch(JSON.stringify(result.structuredContent), /hyd_sk_abcdef123456/);
    assert.deepEqual(JSON.parse(text(result)), result.structuredContent);
  } finally {
    dataBody = undefined;
  }
});

test('error results have no structuredContent', async () => {
  const result = await callTool('get_document', { id: 5 });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent, undefined);
});

test('SSE path returns structuredContent equal to the text', async () => {
  keyScopes = ['*'];
  dataBody = { items: [{ id: 3 }], note: 'hyd_sk_abcdef123456' };
  const { handleMCPMessage } = await import('../src/server.js');
  const { createSSETransport } = await import('../src/transports/sse.js');
  const { app } = createSSETransport(
    { port: 0, apiBaseUrl: process.env.HUGYOURCOMPANY_API_URL as string },
    handleMCPMessage
  );
  const sse = http.createServer(app);
  await new Promise<void>((r) => sse.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${port(sse)}`;
  const auth = { Authorization: 'Bearer hyd_sk_test' };
  const abort = new AbortController();
  try {
    const stream = await fetch(`${base}/sse`, { headers: auth, signal: abort.signal });
    const sessionId = stream.headers.get('x-session-id') as string;
    await fetch(`${base}/messages`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json', 'X-Session-ID': sessionId },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'list_tasks', arguments: {} },
      }),
    });
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let payload:
      | { result: { isError?: boolean; structuredContent?: unknown; content: { text: string }[] } }
      | undefined;
    while (!payload) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const m = buffer.match(/event: message\ndata: (.*)\n\n/);
      if (m) payload = JSON.parse(m[1]);
    }
    assert.ok(payload, 'no message event received');
    assert.notEqual(payload.result.isError, true);
    assert.deepEqual(JSON.parse(payload.result.content[0].text), payload.result.structuredContent);
    assert.doesNotMatch(payload.result.content[0].text, /hyd_sk_abcdef123456/);
  } finally {
    dataBody = undefined;
    abort.abort();
    sse.close();
    sse.closeAllConnections();
  }
});
