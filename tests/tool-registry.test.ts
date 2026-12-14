import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { registerSearchTools } from '../src/tools/search.js';
import { registerDocumentTools } from '../src/tools/documents.js';
import { registerChatTools } from '../src/tools/chat.js';
import { registerKnowledgeTools } from '../src/tools/knowledge.js';
import { registerImportTools } from '../src/tools/import.js';
import { registerWorkTools, WORK_ROUTES } from '../src/tools/work.js';
import { registerActionTools, ACTION_ROUTES } from '../src/tools/actions.js';
import {
  TOOL_SCOPE_REQUIREMENTS,
  registryGaps,
  toolsForScopes,
  checkToolScope,
} from '../src/utils/scope-enforcement.js';
import { getMergedConfig } from '../src/transports/index.js';

const workTools = registerWorkTools();
const actionTools = registerActionTools();
const allTools: Tool[] = [
  ...registerSearchTools(),
  ...registerDocumentTools(),
  ...registerChatTools(),
  ...registerKnowledgeTools(),
  ...registerImportTools(),
  ...workTools,
  ...actionTools,
];
const names = (tools: Tool[]) => tools.map((t) => t.name).sort();
const stub = (name: string): Tool => ({ name, description: name, inputSchema: { type: 'object' } });

test('parsing the merged config in a test process does not throw', () => {
  assert.doesNotThrow(() => getMergedConfig(process.argv.slice(2)));
});

test('every registered tool has a scope entry', () => {
  const gaps = registryGaps(allTools, { workRoutes: WORK_ROUTES, actionRoutes: ACTION_ROUTES });
  assert.deepEqual(gaps.unmapped, []);
  assert.deepEqual(gaps.staleScopes, []);
});

test('every work and action tool has a route and every route has a tool', () => {
  const gaps = registryGaps(allTools, { workRoutes: WORK_ROUTES, actionRoutes: ACTION_ROUTES });
  assert.deepEqual(gaps.orphanRoutes, []);
  for (const t of workTools) assert.ok(WORK_ROUTES[t.name], `${t.name} has no work route`);
  for (const t of actionTools) assert.ok(ACTION_ROUTES[t.name], `${t.name} has no action route`);
});

test('registryGaps reports a deliberately unmapped tool', () => {
  const gaps = registryGaps([...allTools, stub('brand_new_tool')], {
    workRoutes: { ...WORK_ROUTES, ghost_route: { path: () => '/x', query: [] } },
    actionRoutes: ACTION_ROUTES,
  });
  assert.deepEqual(gaps.unmapped, ['brand_new_tool']);
  assert.deepEqual(gaps.orphanRoutes, ['ghost_route']);
});

test('toolsForScopes honours *, group:* and any-of', () => {
  assert.equal(toolsForScopes(allTools, ['*']).length, allTools.length);

  const docsOnly = names(toolsForScopes(allTools, ['docs:read']));
  assert.ok(docsOnly.includes('get_document'));
  assert.ok(docsOnly.includes('search_docs'), 'any-of: docs:read alone is enough for search_docs');
  assert.ok(!docsOnly.includes('create_document'));
  assert.ok(!docsOnly.includes('list_tasks'));

  const tasks = names(toolsForScopes(allTools, ['tasks:*']));
  assert.ok(tasks.includes('list_tasks') && tasks.includes('create_task') && tasks.includes('delete_task'));
  assert.ok(!tasks.includes('get_document'));

  assert.deepEqual(names(toolsForScopes(allTools, [])), ['whoami'], 'only the authenticated-only tool is listed with no scopes');
});

test('listing and calling agree: a listed tool is authorized, a hidden one is denied', () => {
  const scopes = ['docs:read'];
  const listed = new Set(names(toolsForScopes(allTools, scopes)));
  for (const t of allTools) {
    assert.equal(checkToolScope(t.name, scopes).authorized, listed.has(t.name), t.name);
  }
});

test('stdio: a server built with no context lists every registered tool', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { createMcpServer, tools } = await import('../src/server.js');

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  try {
    const listed = await client.listTools();
    assert.deepEqual(names(listed.tools as Tool[]), names(tools as Tool[]));
    assert.ok(listed.tools.length > 0);
  } finally {
    await client.close();
    await server.close();
  }
});

test('a name outside the registry is an unknown tool, not an insufficient scope', () => {
  const r = checkToolScope('nope', ['*']);
  assert.equal(r.authorized, false);
  assert.equal(r.unknownTool, true);
  assert.equal(checkToolScope('get_document', []).unknownTool, false);
  assert.ok(Object.keys(TOOL_SCOPE_REQUIREMENTS).length > 0);
});

const hintTable: Record<string, [boolean, boolean, boolean]> = {
  search_docs: [true, false, false],
  get_document: [true, false, false],
  list_documents: [true, false, false],
  list_collections: [true, false, false],
  list_personas: [true, false, false],
  get_persona: [true, false, false],
  knowledge_query: [true, false, true],
  chat: [false, false, true],
  create_document: [false, false, false],
  update_document: [false, true, false],
};

for (const [label, register] of [
  ['registerSearchTools', registerSearchTools],
  ['registerDocumentTools', registerDocumentTools],
  ['registerChatTools', registerChatTools],
  ['registerKnowledgeTools', registerKnowledgeTools],
] as const) {
  test(`${label}: every tool declares all three boolean hints per the spec table`, () => {
    const tools = register();
    assert.ok(tools.length > 0);
    for (const t of tools) {
      const a = t.annotations ?? {};
      assert.equal(typeof a.readOnlyHint, 'boolean', `${t.name} readOnlyHint`);
      assert.equal(typeof a.destructiveHint, 'boolean', `${t.name} destructiveHint`);
      assert.equal(typeof a.openWorldHint, 'boolean', `${t.name} openWorldHint`);
      assert.deepEqual(
        [a.readOnlyHint, a.destructiveHint, a.openWorldHint],
        hintTable[t.name],
        t.name,
      );
    }
  });
}

test('every tool declares readOnlyHint, destructiveHint and openWorldHint', () => {
  assert.equal(allTools.length, 80);
  for (const t of allTools) {
    const a = t.annotations ?? {};
    assert.equal(typeof a.readOnlyHint, 'boolean', `${t.name} readOnlyHint`);
    assert.equal(typeof a.destructiveHint, 'boolean', `${t.name} destructiveHint`);
    assert.equal(typeof a.openWorldHint, 'boolean', `${t.name} openWorldHint`);
  }
});

test('confirm and DELETE tools are never readOnly', () => {
  for (const t of actionTools) {
    const route = ACTION_ROUTES[t.name];
    if (route.confirm || route.method === 'DELETE') assert.equal(t.annotations?.readOnlyHint, false, t.name);
  }
});

test('GET routes are readOnly', () => {
  for (const t of workTools) assert.equal(t.annotations?.readOnlyHint, true, t.name);
  for (const t of actionTools) {
    if (ACTION_ROUTES[t.name].method === 'GET') assert.equal(t.annotations?.readOnlyHint, true, t.name);
  }
  const attachments = registerImportTools().find((t) => t.name === 'import_attachments');
  assert.equal(attachments?.annotations?.openWorldHint, true);
});

const SPEC_DESTRUCTIVE = ['delete_task', 'archive_session', 'cancel_org_invite', 'delete_document', 'delete_webhook'];
const SPEC_OPEN_WORLD = ['execute_composio_tool', 'create_org_invite', 'create_webhook', 'publish_portal_release', 'generate_in_session', 'update_webhook', 'test_webhook'];

test('DELETE and spec-listed action tools, plus update_document, are destructive', () => {
  for (const t of actionTools) {
    if (ACTION_ROUTES[t.name].method === 'DELETE') assert.equal(t.annotations?.destructiveHint, true, t.name);
  }
  for (const name of SPEC_DESTRUCTIVE) {
    const t = actionTools.find((x) => x.name === name);
    assert.ok(t, `${name} is registered`);
    assert.equal(t.annotations?.destructiveHint, true, name);
  }
  const update = registerDocumentTools().find((t) => t.name === 'update_document');
  assert.equal(update?.annotations?.destructiveHint, true);
});

test('a readOnly tool is never destructive', () => {
  const readOnly = allTools.filter((t) => t.annotations?.readOnlyHint === true);
  assert.ok(readOnly.length > 0);
  for (const t of readOnly) assert.equal(t.annotations?.destructiveHint, false, t.name);
});

test('import tools carry the spec hint tuple', () => {
  const expected: Record<string, [boolean, boolean, boolean]> = {
    import_structure: [false, false, false],
    import_tasks: [false, false, false],
    import_relationships: [false, false, false],
    import_docs: [false, false, false],
    import_attachments: [false, false, true],
  };
  const tools = registerImportTools();
  assert.deepEqual(names(tools), Object.keys(expected).sort());
  for (const t of tools) {
    const a = t.annotations ?? {};
    assert.deepEqual([a.readOnlyHint, a.destructiveHint, a.openWorldHint], expected[t.name], t.name);
  }
});

test('exactly the spec action tools are openWorld', () => {
  for (const t of actionTools) {
    assert.equal(t.annotations?.openWorldHint, SPEC_OPEN_WORLD.includes(t.name), t.name);
  }
  for (const name of SPEC_OPEN_WORLD) assert.ok(actionTools.some((t) => t.name === name), `${name} is registered`);
});

test('src/types.ts imports nothing from ./tools, so hints cannot form a cycle', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/types.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /from\s+['"]\.\/tools/);
});
