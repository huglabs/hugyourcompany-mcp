import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WORK_ROUTES, registerWorkTools } from '../src/tools/work.js';
import { AUTHENTICATED_ONLY, TOOL_SCOPE_REQUIREMENTS, checkToolScope, toolsForScopes } from '../src/utils/scope-enforcement.js';

test('every work tool has a route and a scope', () => {
  for (const { name } of registerWorkTools()) {
    assert.ok(WORK_ROUTES[name], `${name} has no route`);
    if (AUTHENTICATED_ONLY.includes(name)) assert.deepEqual(TOOL_SCOPE_REQUIREMENTS[name], [], `${name} must map to []`);
    else assert.ok(TOOL_SCOPE_REQUIREMENTS[name]?.length, `${name} has no scope`);
  }
});

test('task id must be a positive integer, so it cannot rewrite the path', () => {
  assert.equal(WORK_ROUTES.get_task.path({ id: 7 }), '/tasks/7');
  assert.equal(WORK_ROUTES.get_epic_rollup.path({ id: '7' }), '/tasks/7/rollup');
  for (const id of ['../organizations', '7/../8', 0, -1, 1.5, undefined]) {
    assert.throws(() => WORK_ROUTES.get_task.path({ id }));
  }
});

test('destructive actions refuse non-integer ids', async () => {
  const { ACTION_ROUTES } = await import('../src/tools/actions.js');
  assert.equal(ACTION_ROUTES.delete_document.path({ id: 3 }), '/documents/3');
  assert.throws(() => ACTION_ROUTES.delete_webhook.path({ id: '1/../2' }));
  assert.ok(ACTION_ROUTES.delete_document.confirm && ACTION_ROUTES.create_webhook.confirm);
});

test('task writes carry organization_id only as a validated query, never in the body', async () => {
  const { ACTION_ROUTES } = await import('../src/tools/actions.js');
  const a = { id: 4, organization_id: 9, title: 'x', confirm: true };
  assert.equal(ACTION_ROUTES.update_task.path(a), '/tasks/4?organization_id=9');
  assert.deepEqual(ACTION_ROUTES.update_task.body?.(a), { title: 'x' });
  assert.equal(ACTION_ROUTES.create_task.path({ title: 'x' }), '/tasks');
  assert.throws(() => ACTION_ROUTES.create_task.path({ organization_id: '9&x=1' }));
  assert.ok(ACTION_ROUTES.delete_task.confirm);
});

test('session ids are validated and generation needs confirm', async () => {
  const { ACTION_ROUTES } = await import('../src/tools/actions.js');
  assert.equal(ACTION_ROUTES.generate_in_session.path({ id: 'sess_12' }), '/sessions/sess_12/generate');
  assert.throws(() => ACTION_ROUTES.archive_session.path({ id: '1/../2' }));
  assert.ok(ACTION_ROUTES.generate_in_session.confirm);
});

test('admin actions: approval required, query values validated', async () => {
  const { ACTION_ROUTES } = await import('../src/tools/actions.js');
  for (const n of ['create_org_invite', 'cancel_org_invite', 'publish_portal_release', 'execute_composio_tool']) {
    assert.ok(ACTION_ROUTES[n].confirm, `${n} must need confirm`);
  }
  assert.equal(ACTION_ROUTES.list_portal_releases.path({ portal_id: 2, status: 'draft' }), '/portal/releases?portal_id=2&status=draft');
  assert.throws(() => ACTION_ROUTES.list_portal_releases.path({ portal_id: '2&x=1' }));
  const exec = ACTION_ROUTES.execute_composio_tool.body!;
  assert.deepEqual(exec({ tool: 'SLACK_LIST_CHANNELS', params: {}, organization_id: 3 }, { approved: false }), { tool: 'SLACK_LIST_CHANNELS', params: {}, approve_write: false });
  assert.deepEqual(exec({ tool: 'SLACK_SEND_MESSAGE', params: {} }, { approved: true }), { tool: 'SLACK_SEND_MESSAGE', params: {}, approve_write: true });
});

test('space_id is forwarded by list_tasks, list_sprints and list_time_entries and declared in their schemas', () => {
  const tools = Object.fromEntries(registerWorkTools().map((t) => [t.name, t]));
  for (const n of ['list_lists', 'list_tasks', 'list_sprints', 'list_time_entries']) {
    assert.ok(WORK_ROUTES[n].query.includes('space_id'), `${n} route drops space_id`);
    assert.ok((tools[n].inputSchema.properties as Record<string, unknown>).space_id, `${n} schema lacks space_id`);
  }
  for (const t of Object.values(tools)) assert.doesNotMatch(t.description ?? '', /space is a team|space \(team\)/i);
});

test('task writes do not take a space_id: the list decides the space', async () => {
  const { registerActionTools } = await import('../src/tools/actions.js');
  const create = registerActionTools().find((t) => t.name === 'create_task')!;
  assert.equal((create.inputSchema.properties as Record<string, unknown>).space_id, undefined);
});

const S5_TOOLS: Record<string, { path: Record<string, unknown>; url: string; scopes: string[]; query: string[] }> = {
  get_collection: { path: { id: 5 }, url: '/collections/5', scopes: ['collections:read', 'docs:read'], query: [] },
  list_conversations: { path: {}, url: '/conversations', scopes: ['ai:chat'], query: ['limit', 'cursor'] },
  get_conversation: { path: { id: 'conv_9' }, url: '/conversations/conv_9', scopes: ['ai:chat'], query: [] },
  get_session: { path: { id: 'sess_12' }, url: '/sessions/sess_12', scopes: ['ai:generate'], query: [] },
  get_webhook: { path: { id: 3 }, url: '/webhooks/3', scopes: ['webhooks:manage'], query: [] },
  list_webhook_deliveries: { path: { id: 3 }, url: '/webhooks/3/deliveries', scopes: ['webhooks:manage'], query: ['limit', 'cursor'] },
  rag_status: { path: {}, url: '/chat/rag/status', scopes: ['ai:chat'], query: [] },
  agent_me: { path: {}, url: '/agents/me', scopes: ['runs:read'], query: ['organization_id'] },
  load_skill: { path: { slug: 'release-notes' }, url: '/agents/me/skills/release-notes', scopes: ['runs:read'], query: [] },
  list_memories: { path: {}, url: '/agents/me/memories', scopes: ['runs:read'], query: [] },
  inbox_lite: { path: {}, url: '/agents/inbox', scopes: ['inbox:read'], query: ['organization_id'] },
  list_runs: { path: {}, url: '/agents/runs', scopes: ['runs:read', 'ai:generate'], query: ['status', 'kind', 'page', 'per_page', 'organization_id'] },
  get_run: { path: { id: 8 }, url: '/agents/runs/8', scopes: ['runs:read', 'ai:generate'], query: ['after', 'limit', 'organization_id'] },
  list_routines: { path: {}, url: '/agents/routines', scopes: ['routines:read'], query: ['organization_id'] },
};

for (const [name, spec] of Object.entries(S5_TOOLS)) {
  test(`${name}: registered read-only with the backend scope and route`, () => {
    const tool = registerWorkTools().find((t) => t.name === name);
    assert.ok(tool, `${name} not registered`);
    assert.equal(tool.annotations?.readOnlyHint, true);
    assert.equal(tool.annotations?.destructiveHint, false);
    assert.deepEqual(TOOL_SCOPE_REQUIREMENTS[name], spec.scopes);
    assert.equal(WORK_ROUTES[name].path(spec.path), spec.url);
    assert.deepEqual(WORK_ROUTES[name].query, spec.query);
    for (const q of spec.query) assert.ok((tool.inputSchema.properties as Record<string, unknown>)[q], `${name} schema lacks ${q}`);
  });
}

test('S5 id validators reject traversal and the wrong id shape', () => {
  const bad = ['../organizations', '1/../2', '1?x=1', '', 0, -1, 1.5, undefined];
  for (const n of ['get_collection', 'get_webhook', 'list_webhook_deliveries', 'get_run']) {
    for (const id of bad) assert.throws(() => WORK_ROUTES[n].path({ id }), `${n} accepted ${String(id)}`);
    assert.throws(() => WORK_ROUTES[n].path({ id: 'wh_3' }));
  }
  for (const id of [...bad, 'sess_1', 'conv_1x']) assert.throws(() => WORK_ROUTES.get_conversation.path({ id }), `conversation accepted ${String(id)}`);
  assert.equal(WORK_ROUTES.get_conversation.path({ id: 9 }), '/conversations/9');
  for (const id of [...bad.filter((b) => b !== 0), 'conv_1', 'sess_']) assert.throws(() => WORK_ROUTES.get_session.path({ id }), `session accepted ${String(id)}`);
  assert.equal(WORK_ROUTES.get_session.path({ id: 12 }), '/sessions/12');
});

test('get_session reuses the action sessionId validator', async () => {
  const actions = await import('../src/tools/actions.js');
  assert.equal(typeof actions.sessionId, 'function');
  for (const id of ['sess_12', '12', '1/../2']) {
    const viaWork = (() => { try { return WORK_ROUTES.get_session.path({ id }); } catch { return 'throws'; } })();
    const viaAction = (() => { try { return `/sessions/${actions.sessionId(id)}`; } catch { return 'throws'; } })();
    assert.equal(viaWork, viaAction);
  }
});

test('list_org_members: GET /organization/members, forwards organization_id, needs orgs:read, read-only', () => {
  const tool = registerWorkTools().find((t) => t.name === 'list_org_members');
  assert.ok(tool, 'list_org_members not registered');
  assert.equal(WORK_ROUTES.list_org_members.path({}), '/organization/members');
  assert.deepEqual(WORK_ROUTES.list_org_members.query, ['organization_id']);
  assert.ok((tool.inputSchema.properties as Record<string, unknown>).organization_id);
  assert.deepEqual(TOOL_SCOPE_REQUIREMENTS.list_org_members, ['orgs:read']);
  assert.equal(tool.annotations?.readOnlyHint, true);
  assert.equal(tool.annotations?.destructiveHint, false);
  assert.equal(tool.annotations?.openWorldHint, false);
});

test('whoami: GET /user/me, no arguments, read-only, authenticated-only', () => {
  const tool = registerWorkTools().find((t) => t.name === 'whoami');
  assert.ok(tool, 'whoami not registered');
  assert.equal(WORK_ROUTES.whoami.path({}), '/user/me');
  assert.deepEqual(WORK_ROUTES.whoami.query, []);
  assert.deepEqual(Object.keys(tool.inputSchema.properties ?? {}), []);
  assert.deepEqual(TOOL_SCOPE_REQUIREMENTS.whoami, []);
  assert.ok(AUTHENTICATED_ONLY.includes('whoami'));
  assert.equal(tool.annotations?.readOnlyHint, true);
  assert.equal(tool.annotations?.destructiveHint, false);
});

test('whoami is listed and callable with no scope; list_org_members needs orgs:read', () => {
  const all = registerWorkTools();
  const names = (scopes: string[]) => toolsForScopes(all, scopes).map((t) => t.name);
  assert.ok(names([]).includes('whoami'));
  assert.ok(!names([]).includes('list_org_members'));
  assert.equal(checkToolScope('whoami', []).authorized, true);
  assert.equal(checkToolScope('whoami', []).unknownTool, false);
  assert.equal(checkToolScope('whoami', ['docs:read']).authorized, true);
  assert.equal(checkToolScope('list_org_members', []).authorized, false);
  assert.equal(checkToolScope('list_org_members', ['docs:read']).authorized, false);
  assert.equal(checkToolScope('list_org_members', ['orgs:read']).authorized, true);
  assert.equal(checkToolScope('list_org_members', ['orgs:*']).authorized, true);
  assert.ok(names(['orgs:read']).includes('list_org_members'));
});

test('list_document_comments is a docs:read GET route validated by the document public id', () => {
  const doc = 'doc_0123456789abcdef01234567';
  assert.equal(WORK_ROUTES.list_document_comments.path({ id: doc }), `/documents/${doc}/comments`);
  for (const id of [5, '5', 'doc_xyz', 'doc_0123456789ABCDEF01234567', `${doc}/../x`, `${doc}0`, '../organizations', undefined]) {
    assert.throws(() => WORK_ROUTES.list_document_comments.path({ id }), /id/, String(id));
  }
  assert.deepEqual(TOOL_SCOPE_REQUIREMENTS.list_document_comments, ['docs:read']);
  const t = registerWorkTools().find((x) => x.name === 'list_document_comments')!;
  assert.equal(t.annotations!.readOnlyHint, true);
  assert.equal(t.annotations!.destructiveHint, false);
  assert.equal(t.annotations!.openWorldHint, false);
  assert.equal((t.inputSchema.properties as Record<string, { type: string }>).id.type, 'string');
  assert.deepEqual(t.inputSchema.required, ['id']);
  assert.equal(checkToolScope('list_document_comments', ['docs:read']).authorized, true);
  assert.equal(checkToolScope('list_document_comments', ['tasks:read']).authorized, false);
});
