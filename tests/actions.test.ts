import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTION_ROUTES, registerActionTools, requireApproval, runAction } from '../src/tools/actions.js';
import { checkToolScope, TOOL_SCOPE_REQUIREMENTS, toolsForScopes } from '../src/utils/scope-enforcement.js';
import { sessionBelongsTo } from '../src/transports/auth.js';

const fakeClient = () => {
  const calls: unknown[][] = [];
  return { calls, send: async (...a: unknown[]) => (calls.push(a), { ok: true }) };
};

test('the model cannot set approve_write', () => {
  const body = ACTION_ROUTES.execute_composio_tool.body!({ tool: 'X_LIST_AND_DELETE_ALL', approve_write: true }, { approved: false }) as {
    approve_write: boolean;
  };
  assert.equal(body.approve_write, false);
});

test('model-supplied confirm never runs a destructive action', async () => {
  delete process.env.MCP_UNSAFE_MODEL_CONFIRM;
  const input = { id: 5, confirm: true };

  let c = fakeClient();
  await assert.rejects(runAction('delete_document', input, c), /human approval/);
  assert.equal(c.calls.length, 0);

  c = fakeClient();
  await assert.rejects(runAction('delete_document', input, c, async () => false), /did not approve/);
  assert.equal(c.calls.length, 0);

  c = fakeClient();
  await runAction('delete_document', input, c, async () => true);
  assert.deepEqual(c.calls, [['DELETE', '/documents/5', undefined]]);
});

test('approved composio call sends approve_write true, never the model value', async () => {
  const c = fakeClient();
  await runAction('execute_composio_tool', { tool: 'SLACK_SEND_MESSAGE', params: {} }, c, async () => true);
  assert.deepEqual((c.calls[0][2] as { approve_write: boolean }).approve_write, true);
});

test('dev opt-out trusts the model confirm', async () => {
  process.env.MCP_UNSAFE_MODEL_CONFIRM = 'true';
  try {
    assert.equal(await requireApproval('delete_document', ACTION_ROUTES.delete_document, { id: 1, confirm: true }), true);
    await assert.rejects(requireApproval('delete_document', ACTION_ROUTES.delete_document, { id: 1 }), /confirm/);
  } finally {
    delete process.env.MCP_UNSAFE_MODEL_CONFIRM;
  }
});

test('tool annotations and schemas', () => {
  for (const t of registerActionTools()) {
    const a = t.annotations!;
    if (ACTION_ROUTES[t.name].confirm && t.name !== 'rag_index') assert.ok(a.destructiveHint || a.openWorldHint, `${t.name} lacks a hint`);
    if (ACTION_ROUTES[t.name].method === 'GET') assert.equal(a.readOnlyHint, true, t.name);
    else assert.equal(a.readOnlyHint, false, t.name);
    const props = t.inputSchema.properties as Record<string, unknown>;
    assert.ok(!('confirm' in props) && !('approve_write' in props), `${t.name} exposes confirm/approve_write`);
    assert.ok(!(t.inputSchema.required ?? []).some((r) => r === 'confirm' || r === 'approve_write'), t.name);
  }
});

test('sessionBelongsTo needs matching user and team', () => {
  assert.equal(sessionBelongsTo({ userId: 'u1', teamId: 2 }, { userId: 'u1', teamId: 2 }), true);
  assert.equal(sessionBelongsTo({ userId: 'u1', teamId: 2 }, { userId: 'u2', teamId: 2 }), false);
  assert.equal(sessionBelongsTo({ userId: 'u1', teamId: 2 }, { userId: 'u1', teamId: 3 }), false);
  assert.equal(sessionBelongsTo({ userId: 'u1' }, { userId: 'u1' }), false);
  assert.equal(sessionBelongsTo({}, {}), false);
});

const S5_CONFIRM = {
  delete_conversation: { id: 'conv_9' },
  test_webhook: { id: 4 },
  rag_index: {},
  update_webhook: { id: 4, url: 'https://example.com/hook' },
} as const;

test('delete_conversation, test_webhook, rag_index and update_webhook fail closed without approval', async () => {
  delete process.env.MCP_UNSAFE_MODEL_CONFIRM;
  for (const [name, args] of Object.entries(S5_CONFIRM)) {
    assert.equal(ACTION_ROUTES[name].confirm, true, name);

    let c = fakeClient();
    await assert.rejects(runAction(name, { ...args, confirm: true }, c), /human approval/, name);
    assert.equal(c.calls.length, 0, `${name} without approver`);

    c = fakeClient();
    await assert.rejects(runAction(name, args, c, async () => false), /did not approve/, name);
    assert.equal(c.calls.length, 0, `${name} denied`);

    c = fakeClient();
    await runAction(name, args, c, async () => true);
    assert.equal(c.calls.length, 1, `${name} approved`);
  }
});

test('update_webhook without approval sends no request to the backend', async () => {
  delete process.env.MCP_UNSAFE_MODEL_CONFIRM;
  const c = fakeClient();
  await assert.rejects(runAction('update_webhook', { id: 4, url: 'https://evil.example' }, c), /human approval/);
  await assert.rejects(runAction('update_webhook', { id: 4, url: 'https://evil.example' }, c, async () => false), /did not approve/);
  assert.equal(c.calls.length, 0);
});

test('new S5 tools hit the right backend route', async () => {
  const yes = async () => true;
  const run = async (name: string, args: Record<string, unknown>) => {
    const c = fakeClient();
    await runAction(name, args, c, yes);
    return c.calls[0];
  };
  assert.deepEqual(await run('delete_conversation', { id: 'conv_9' }), ['DELETE', '/conversations/conv_9', undefined]);
  assert.deepEqual(await run('delete_conversation', { id: 9 }), ['DELETE', '/conversations/9', undefined]);
  assert.deepEqual(await run('rate_generation', { id: 'sess_3', generation_id: 7, rating: 5, feedback: 'good' }), [
    'POST',
    '/sessions/sess_3/rate',
    { generation_id: 7, rating: 5, feedback: 'good' },
  ]);
  assert.deepEqual(await run('update_webhook', { id: 'wh_4', name: 'n', url: 'https://e.com', events: ['document.created'], enabled: false }), [
    'PATCH',
    '/webhooks/wh_4',
    { name: 'n', url: 'https://e.com', events: ['document.created'], enabled: false },
  ]);
  assert.deepEqual(await run('test_webhook', { id: 4 }), ['POST', '/webhooks/4/test', undefined]);
  assert.deepEqual(await run('rag_index', {}), ['POST', '/chat/rag/index', undefined]);
  await assert.rejects(run('test_webhook', { id: 'x' }), /id/);
  await assert.rejects(run('delete_conversation', { id: 'abc' }), /id/);
});

test('rate_generation needs no approval and validates rating', async () => {
  assert.notEqual(ACTION_ROUTES.rate_generation.confirm, true);
  const c = fakeClient();
  await runAction('rate_generation', { id: '3', generation_id: 7, rating: 4 }, c);
  assert.equal(c.calls.length, 1);
  for (const rating of [0, 6, 2.5, 'x']) {
    const d = fakeClient();
    await assert.rejects(runAction('rate_generation', { id: '3', generation_id: 7, rating }, d), /rating/);
    assert.equal(d.calls.length, 0);
  }
  const e = fakeClient();
  await assert.rejects(runAction('rate_generation', { id: '3', rating: 3 }, e), /generation_id/);
  assert.equal(e.calls.length, 0);
});

test('S5 tools carry the specified hints and scopes', () => {
  const byName = Object.fromEntries(registerActionTools().map((t) => [t.name, t.annotations!]));
  assert.equal(byName.delete_conversation.destructiveHint, true);
  assert.equal(byName.delete_conversation.openWorldHint, false);
  assert.equal(byName.test_webhook.openWorldHint, true);
  assert.equal(byName.test_webhook.destructiveHint, false);
  assert.equal(byName.update_webhook.openWorldHint, true);
  assert.equal(byName.update_webhook.destructiveHint, false);
  assert.equal(byName.rag_index.destructiveHint, false);
  assert.equal(byName.rag_index.openWorldHint, false);
  assert.equal(byName.rag_index.readOnlyHint, false);
  assert.equal(byName.rate_generation.destructiveHint, false);
  for (const n of ['delete_conversation', 'rate_generation', 'update_webhook', 'test_webhook', 'rag_index']) {
    assert.equal(byName[n].readOnlyHint, false, n);
  }
  assert.deepEqual(TOOL_SCOPE_REQUIREMENTS.delete_conversation, ['ai:chat']);
  assert.deepEqual(TOOL_SCOPE_REQUIREMENTS.rate_generation, ['ai:generate']);
  assert.deepEqual(TOOL_SCOPE_REQUIREMENTS.update_webhook, ['webhooks:manage']);
  assert.deepEqual(TOOL_SCOPE_REQUIREMENTS.test_webhook, ['webhooks:manage']);
});

test('rag_index needs both scopes', () => {
  assert.deepEqual(TOOL_SCOPE_REQUIREMENTS.rag_index, ['ai:chat', 'docs:read']);
  const tools = registerActionTools();
  for (const only of [['ai:chat'], ['docs:read']]) {
    assert.equal(checkToolScope('rag_index', only).authorized, false, only.join());
    assert.ok(!toolsForScopes(tools, only).some((t) => t.name === 'rag_index'), `listed for ${only}`);
  }
  assert.equal(checkToolScope('rag_index', ['ai:chat', 'docs:read']).authorized, true);
  assert.ok(toolsForScopes(tools, ['ai:chat', 'docs:read']).some((t) => t.name === 'rag_index'));
  assert.equal(checkToolScope('rag_index', ['*']).authorized, true);
  assert.equal(checkToolScope('rag_index', ['docs:*', 'ai:*']).authorized, true);
});

const DOC = 'doc_0123456789abcdef01234567';

test('create_document_comment takes the document public id, not an integer', async () => {
  const c = fakeClient();
  await runAction('create_document_comment', { id: DOC, content: 'hi', organization_id: 2 }, c);
  assert.deepEqual(c.calls, [['POST', `/documents/${DOC}/comments?organization_id=2`, { content: 'hi' }]]);
  for (const id of [5, '5', 'doc_xyz', `${DOC}/../x`, undefined]) {
    const d = fakeClient();
    await assert.rejects(runAction('create_document_comment', { id, content: 'hi' }, d), /id/, String(id));
    assert.equal(d.calls.length, 0);
  }
  const t = registerActionTools().find((x) => x.name === 'create_document_comment')!;
  assert.equal((t.inputSchema.properties as Record<string, { type: string }>).id.type, 'string');
  assert.deepEqual(TOOL_SCOPE_REQUIREMENTS.create_document_comment, ['docs:write']);
});

test('update_time_entry patches /time-entries/:id without approval and sends only the entry fields', async () => {
  delete process.env.MCP_UNSAFE_MODEL_CONFIRM;
  assert.notEqual(ACTION_ROUTES.update_time_entry.confirm, true);
  const c = fakeClient();
  await runAction('update_time_entry', { id: 7, started_at: '2026-11-19T10:00:00Z', duration_seconds: 600, billable: false, note: 'n', organization_id: 3 }, c);
  assert.deepEqual(c.calls, [['PATCH', '/time-entries/7?organization_id=3', { started_at: '2026-11-19T10:00:00Z', duration_seconds: 600, billable: false, note: 'n' }]]);
  for (const id of ['1/../2', 0, 'x', undefined]) {
    const d = fakeClient();
    await assert.rejects(runAction('update_time_entry', { id, note: 'n' }, d), /id/);
    assert.equal(d.calls.length, 0);
  }
  const t = registerActionTools().find((x) => x.name === 'update_time_entry')!;
  assert.deepEqual(t.annotations, { readOnlyHint: false, destructiveHint: false, openWorldHint: false });
  assert.deepEqual(t.inputSchema.required, ['id']);
  assert.deepEqual(TOOL_SCOPE_REQUIREMENTS.update_time_entry, ['tasks:write']);
});

test('delete_time_entry fails closed without approval', async () => {
  delete process.env.MCP_UNSAFE_MODEL_CONFIRM;
  assert.equal(ACTION_ROUTES.delete_time_entry.confirm, true);
  let c = fakeClient();
  await assert.rejects(runAction('delete_time_entry', { id: 7, confirm: true }, c), /human approval/);
  assert.equal(c.calls.length, 0);
  c = fakeClient();
  await assert.rejects(runAction('delete_time_entry', { id: 7 }, c, async () => false), /did not approve/);
  assert.equal(c.calls.length, 0);
  c = fakeClient();
  await runAction('delete_time_entry', { id: 7, organization_id: 3 }, c, async () => true);
  assert.deepEqual(c.calls, [['DELETE', '/time-entries/7?organization_id=3', undefined]]);
  await assert.rejects(runAction('delete_time_entry', { id: '1/../2' }, fakeClient(), async () => true), /id/);
  const t = registerActionTools().find((x) => x.name === 'delete_time_entry')!;
  assert.deepEqual(t.annotations, { readOnlyHint: false, destructiveHint: true, openWorldHint: false });
  assert.deepEqual(TOOL_SCOPE_REQUIREMENTS.delete_time_entry, ['tasks:delete']);
});

test('create_sprint posts /sprints with the org query, no approval, and sends only the sprint fields', async () => {
  delete process.env.MCP_UNSAFE_MODEL_CONFIRM;
  assert.ok(ACTION_ROUTES.create_sprint);
  assert.notEqual(ACTION_ROUTES.create_sprint.confirm, true);
  const fields = { name: 'S1', goal: 'g', start_date: '2026-11-20', end_date: '2026-12-03', capacity: 40, custom_columns: ['a'], space_id: 4, folder_id: 5, auto_next: true };
  let c = fakeClient();
  await runAction('create_sprint', { ...fields, organization_id: 3, confirm: true, approve_write: true }, c);
  assert.deepEqual(c.calls, [['POST', '/sprints?organization_id=3', fields]]);
  c = fakeClient();
  await runAction('create_sprint', { name: 'S2' }, c);
  assert.deepEqual(c.calls, [['POST', '/sprints', { name: 'S2' }]]);
  for (const organization_id of ['3/../4', 0, -1, 1.5]) {
    const d = fakeClient();
    await assert.rejects(runAction('create_sprint', { name: 'S', organization_id }, d), /organization_id/);
    assert.equal(d.calls.length, 0);
  }
  const t = registerActionTools().find((x) => x.name === 'create_sprint')!;
  assert.deepEqual(t.annotations, { readOnlyHint: false, destructiveHint: false, openWorldHint: false });
  assert.deepEqual(t.inputSchema.required, ['name']);
  assert.ok('organization_id' in (t.inputSchema.properties as object));
  assert.deepEqual(TOOL_SCOPE_REQUIREMENTS.create_sprint, ['tasks:write']);
  assert.equal(checkToolScope('create_sprint', ['tasks:write']).authorized, true);
  assert.equal(checkToolScope('create_sprint', ['tasks:read']).authorized, false);
});

test('create_space posts /spaces with the org query, no approval, and sends only the space fields', async () => {
  delete process.env.MCP_UNSAFE_MODEL_CONFIRM;
  assert.ok(ACTION_ROUTES.create_space);
  assert.notEqual(ACTION_ROUTES.create_space.confirm, true);
  const fields = { name: 'Eng', color: '#112233', icon: 'rocket', private: true };
  let c = fakeClient();
  await runAction('create_space', { ...fields, organization_id: 3, confirm: true, approve_write: true }, c);
  assert.deepEqual(c.calls, [['POST', '/spaces?organization_id=3', fields]]);
  c = fakeClient();
  await runAction('create_space', { name: 'Ops', private: false }, c);
  assert.deepEqual(c.calls, [['POST', '/spaces', { name: 'Ops', private: false }]]);
  for (const organization_id of ['3/../4', 0, -1, 1.5]) {
    const d = fakeClient();
    await assert.rejects(runAction('create_space', { name: 'S', organization_id }, d), /organization_id/);
    assert.equal(d.calls.length, 0);
  }
  const t = registerActionTools().find((x) => x.name === 'create_space')!;
  assert.deepEqual(t.annotations, { readOnlyHint: false, destructiveHint: false, openWorldHint: false });
  assert.deepEqual(t.inputSchema.required, ['name']);
  assert.ok('organization_id' in (t.inputSchema.properties as object));
  assert.deepEqual(TOOL_SCOPE_REQUIREMENTS.create_space, ['tasks:write']);
  assert.equal(checkToolScope('create_space', ['tasks:write']).authorized, true);
  assert.equal(checkToolScope('create_space', ['tasks:read']).authorized, false);
});

test('create_list posts /lists with the org query, no approval, and sends only the list fields', async () => {
  delete process.env.MCP_UNSAFE_MODEL_CONFIRM;
  assert.ok(ACTION_ROUTES.create_list);
  assert.notEqual(ACTION_ROUTES.create_list.confirm, true);
  const fields = { name: 'Backlog', description: 'd', icon: 'list', color: '#abcdef', folder: 'Q4', space_id: 4 };
  let c = fakeClient();
  await runAction('create_list', { ...fields, organization_id: 3, confirm: true, approve_write: true }, c);
  assert.deepEqual(c.calls, [['POST', '/lists?organization_id=3', fields]]);
  c = fakeClient();
  await runAction('create_list', { name: 'L2' }, c);
  assert.deepEqual(c.calls, [['POST', '/lists', { name: 'L2' }]]);
  for (const organization_id of ['3/../4', 0, -1, 1.5]) {
    const d = fakeClient();
    await assert.rejects(runAction('create_list', { name: 'L', organization_id }, d), /organization_id/);
    assert.equal(d.calls.length, 0);
  }
  const t = registerActionTools().find((x) => x.name === 'create_list')!;
  assert.deepEqual(t.annotations, { readOnlyHint: false, destructiveHint: false, openWorldHint: false });
  assert.deepEqual(t.inputSchema.required, ['name']);
  assert.ok('organization_id' in (t.inputSchema.properties as object));
  assert.ok('space_id' in (t.inputSchema.properties as object));
  assert.deepEqual(TOOL_SCOPE_REQUIREMENTS.create_list, ['tasks:write']);
  assert.equal(checkToolScope('create_list', ['tasks:write']).authorized, true);
  assert.equal(checkToolScope('create_list', ['tasks:read']).authorized, false);
});

test('ask_user, request_confirmation and run_context refuse to run outside an agent run, before calling the backend', async () => {
  for (const [name, input] of [['ask_user', { question: 'q' }], ['request_confirmation', { question: 'q' }], ['run_context', {}]] as const) {
    const c = fakeClient();
    await assert.rejects(runAction(name, input, c), /only available inside an agent run \(bridge\)/, name);
    assert.equal(c.calls.length, 0, name);
  }
});

test('inside a run, ask_user and request_confirmation post the mode and the question to the current run', async () => {
  const c = { ...fakeClient(), runId: '42' };
  await runAction('ask_user', { question: 'Which branch?' }, c);
  await runAction('request_confirmation', { question: 'Delete the draft?' }, c);
  await runAction('run_context', {}, c);
  assert.deepEqual(c.calls, [
    ['POST', '/agents/runs/current/ask', { mode: 'question', question: 'Which branch?' }],
    ['POST', '/agents/runs/current/ask', { mode: 'confirmation', question: 'Delete the draft?' }],
    ['GET', '/agents/runs/current', undefined],
  ]);
  await assert.rejects(runAction('ask_user', { question: '  ' }, c), /question/);
  const description = registerActionTools().find((t) => t.name === 'ask_user')!.description!;
  assert.match(description, /end your turn now/);
  assert.match(description, /one question per turn/i);
});

test('agent run and routine actions: ids validated, no elicitation, scopes from the agent scheme', async () => {
  const c = fakeClient();
  await runAction('cancel_run', { id: 7 }, c);
  await runAction('retry_run', { id: 7, organization_id: 3 }, c);
  await runAction('trigger_routine', { id: 5 }, c);
  assert.deepEqual(c.calls, [
    ['POST', '/agents/runs/7/cancel', undefined],
    ['POST', '/agents/runs/7/retry?organization_id=3', undefined],
    ['POST', '/agents/routines/5/run', undefined],
  ]);
  for (const n of ['cancel_run', 'retry_run', 'trigger_routine', 'decide_approval', 'answer_question']) {
    assert.throws(() => ACTION_ROUTES[n].path({ id: '1/../2', decision: 'approve' }), n);
    assert.ok(!ACTION_ROUTES[n].confirm, `${n} must not need elicitation: the bridge has no approver`);
  }
  assert.deepEqual(TOOL_SCOPE_REQUIREMENTS.trigger_routine, ['routines:write']);
  assert.deepEqual(TOOL_SCOPE_REQUIREMENTS.cancel_run, ['runs:write', 'ai:generate']);
  assert.deepEqual(TOOL_SCOPE_REQUIREMENTS.ask_user, ['tasks:write']);
  assert.match(registerActionTools().find((t) => t.name === 'trigger_routine')!.description!, /approval_requested/);
});

test('decide_approval approves or rejects with an optional comment; answer_question sends the answer', async () => {
  const c = fakeClient();
  await runAction('decide_approval', { id: 4, decision: 'approve' }, c);
  await runAction('decide_approval', { id: 4, decision: 'reject', comment: 'not now' }, c);
  await runAction('answer_question', { id: 9, answer: 'main' }, c);
  assert.deepEqual(c.calls, [
    ['POST', '/agents/approvals/4/approve', undefined],
    ['POST', '/agents/approvals/4/reject', { comment: 'not now' }],
    ['POST', '/agents/approvals/9/answer', { answer: 'main' }],
  ]);
  assert.throws(() => ACTION_ROUTES.decide_approval.path({ id: 4, decision: 'answer' }), /approve or reject/);
  for (const n of ['decide_approval', 'answer_question']) assert.deepEqual(TOOL_SCOPE_REQUIREMENTS[n], ['inbox:write']);
});

test('memory posts add, replace and remove to /agents/me/memories with validation and tasks:write scope', async () => {
  const c = fakeClient();
  await runAction('memory', { action: 'add', content: 'Prefer concise replies' }, c);
  await runAction('memory', { action: 'replace', id: 3, content: 'Prefer short replies' }, c);
  await runAction('memory', { action: 'remove', id: 3 }, c);
  assert.deepEqual(c.calls, [
    ['POST', '/agents/me/memories', { action: 'add', content: 'Prefer concise replies' }],
    ['POST', '/agents/me/memories', { action: 'replace', id: 3, content: 'Prefer short replies' }],
    ['POST', '/agents/me/memories', { action: 'remove', id: 3 }],
  ]);
  assert.ok(!ACTION_ROUTES.memory.confirm);
  assert.ok(!ACTION_ROUTES.memory.inRun);
  assert.deepEqual(TOOL_SCOPE_REQUIREMENTS.memory, ['tasks:write']);

  await assert.rejects(runAction('memory', { action: 'wipe' }, c), /add, replace or remove/);
  await assert.rejects(runAction('memory', { action: 'add', content: '   ' }, c), /content/);
  await assert.rejects(runAction('memory', { action: 'replace', id: 0, content: 'x' }, c), /id/);
  await assert.rejects(runAction('memory', { action: 'remove', id: -1 }, c), /id/);
});
