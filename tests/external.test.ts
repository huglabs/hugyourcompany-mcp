import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callExternalTool, isExternalTool, listExternalTools } from '../src/tools/external.js';
import { tools } from '../src/server.js';

const fakeClient = (opts: { runId?: string; list?: unknown; listError?: boolean; reply?: unknown }) => {
  const sent: unknown[][] = [];
  return {
    sent,
    runId: opts.runId,
    get: async () => {
      if (opts.listError) throw new Error('API Error: 403 - This endpoint is for an agent\'s key');
      return opts.list;
    },
    send: async (...a: unknown[]) => (sent.push(a), opts.reply),
  };
};

const listed = {
  tools: [
    { name: 'mcp__gh__read_page', description: 'Read a page', input_schema: { type: 'object', properties: { id: { type: 'string' } } }, read_only: true, connection: 'gh', tool: 'read_page' },
    { name: 'mcp__gh__create_issue', description: 'Create an issue', input_schema: {}, read_only: false, connection: 'gh', tool: 'create.issue' },
  ],
};

test('no built-in tool takes the external prefix', () => {
  assert.deepEqual(tools.filter((t) => isExternalTool(t.name)).map((t) => t.name), []);
});

test('external tools are listed with their source, and writes say they wait', async () => {
  const out = await listExternalTools(fakeClient({ runId: '7', list: listed }));
  assert.deepEqual(out.map((t) => t.name), ['mcp__gh__read_page', 'mcp__gh__create_issue']);
  assert.equal(out[0].description, '[External: gh] Read a page');
  assert.match(out[1].description ?? '', /^\[External: gh\] Waits for the approval .*end your turn/);
  assert.equal(out[1].inputSchema.type, 'object', 'a schema without a type still reads as an object');
});

test('a list the platform refuses leaves the other tools alone', async () => {
  assert.deepEqual(await listExternalTools(fakeClient({ listError: true })), []);
});

test('a call needs the run the bridge started', async () => {
  const c = fakeClient({ reply: { status: 'done', text: 'x' } });
  await assert.rejects(callExternalTool(c, 'mcp__gh__read_page', {}), /only available inside an agent run/);
  assert.equal(c.sent.length, 0);
});

test('a read returns the server text, with the error flag the platform set', async () => {
  let c = fakeClient({ runId: '7', reply: { status: 'done', text: 'page 9' } });
  let res = await callExternalTool(c, 'mcp__gh__read_page', { id: '9' });
  assert.deepEqual(c.sent, [['POST', '/agents/me/mcp-tools/call', { name: 'mcp__gh__read_page', arguments: { id: '9' } }]]);
  assert.deepEqual(res, { content: [{ type: 'text', text: 'page 9' }] });

  c = fakeClient({ runId: '7', reply: { status: 'done', text: 'repo not found', is_error: true } });
  res = await callExternalTool(c, 'mcp__gh__read_page', undefined);
  assert.equal(res.isError, true);
  assert.deepEqual((c.sent[0][2] as { arguments: unknown }).arguments, {});
});

test('a write tells the agent to end its turn', async () => {
  const c = fakeClient({
    runId: '7',
    reply: { status: 'pending_approval', approval_id: 42, message: 'This call waits for the approval of the person you act for. End your turn now; the outcome arrives in the next turn.' },
  });
  const res = await callExternalTool(c, 'mcp__gh__create_issue', { title: 'Bug' });
  assert.equal(res.isError, undefined);
  assert.match(res.content[0].text, /End your turn now.*\(approval 42\)/);
});
