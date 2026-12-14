import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerKnowledgeTools } from '../src/tools/knowledge.js';
import { registerSearchTools } from '../src/tools/search.js';
import { registerDocumentTools } from '../src/tools/documents.js';
import { registerChatTools } from '../src/tools/chat.js';
import { registerImportTools } from '../src/tools/import.js';
import { registerWorkTools } from '../src/tools/work.js';
import { registerActionTools, runAction } from '../src/tools/actions.js';
import { toToolResult } from '../src/utils/content-filter.js';
import { compileToolSchemas, validateArgs } from '../src/utils/validate-args.js';

const tools = [
  {
    name: 'sample',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, limit: { type: 'number' } },
      required: ['id'],
    },
  },
  {
    name: 'strict_sample',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      additionalProperties: false,
    },
  },
];

compileToolSchemas([
  ...tools,
  ...registerSearchTools(),
  ...registerDocumentTools(),
  ...registerChatTools(),
  ...registerKnowledgeTools(),
  ...registerImportTools(),
  ...registerActionTools(),
  ...registerWorkTools(),
]);

test('rejects a wrong type naming the field', () => {
  const err = validateArgs('sample', { id: 'a', limit: '7' });
  assert.ok(err);
  assert.match(err, /^limit: /);
});

test('rejects a missing required field', () => {
  const err = validateArgs('sample', {});
  assert.ok(err);
  assert.match(err, /^id: /);
});

test('treats undefined arguments as an empty object', () => {
  assert.match(validateArgs('sample', undefined) ?? '', /^id: /);
});

test('accepts valid arguments', () => {
  assert.equal(validateArgs('sample', { id: 'a', limit: 3 }), null);
});

test('accepts unknown properties the schema does not forbid', () => {
  assert.equal(validateArgs('sample', { id: 'a', extra: true }), null);
});

test('rejects unknown properties when the schema forbids them', () => {
  const err = validateArgs('strict_sample', { extra: true });
  assert.ok(err);
  assert.match(err, /extra/);
});

test('does not coerce types', () => {
  assert.ok(validateArgs('sample', { id: 5 }));
});

test('unknown tool returns an error string', () => {
  assert.match(validateArgs('nope', {}) ?? '', /nope/);
});

test('create_document rejects a non-numeric collection_id naming the field', () => {
  const err = validateArgs('create_document', { title: 't', content: 'c', collection_id: 'abc' });
  assert.ok(err);
  assert.match(err, /^collection_id: /);
});

test('create_document accepts a numeric collection_id', () => {
  assert.equal(validateArgs('create_document', { title: 't', content: 'c', collection_id: 7 }), null);
});

test('create_sprint and create_list refuse a negative space_id or folder_id before any request', () => {
  assert.match(validateArgs('create_sprint', { name: 'S', space_id: -1 }) ?? '', /^space_id: /);
  assert.match(validateArgs('create_sprint', { name: 'S', folder_id: -1 }) ?? '', /^folder_id: /);
  assert.match(validateArgs('create_list', { name: 'L', space_id: -1 }) ?? '', /^space_id: /);
});

test('create_sprint and create_list still accept space_id 0 and an omitted space_id', () => {
  assert.equal(validateArgs('create_sprint', { name: 'S', space_id: 0, folder_id: 0 }), null);
  assert.equal(validateArgs('create_sprint', { name: 'S' }), null);
  assert.equal(validateArgs('create_list', { name: 'L', space_id: 0 }), null);
  assert.equal(validateArgs('create_list', { name: 'L' }), null);
});

test('a create_sprint partial-success warning reaches the text and structuredContent of the tool result', async () => {
  const body = { id: 9, name: 'S', warning: 'Sprint created, but its auto-next automation was not saved.' };
  const result = toToolResult(await runAction('create_sprint', { name: 'S', auto_next: true }, { send: async () => body }));
  assert.equal((result.structuredContent as { warning?: string }).warning, body.warning);
  assert.match(result.content[0].text, /"warning": "Sprint created, but its auto-next automation was not saved\."/);
});

test('create_task refuses a negative list_id or parent_id naming the field', () => {
  assert.match(validateArgs('create_task', { title: 'T', list_id: -1 }) ?? '', /^list_id: /);
  assert.match(validateArgs('create_task', { title: 'T', parent_id: -1 }) ?? '', /^parent_id: /);
});

test('create_task still accepts list_id 0, parent_id 0 and both omitted', () => {
  assert.equal(validateArgs('create_task', { title: 'T', list_id: 0, parent_id: 0 }), null);
  assert.equal(validateArgs('create_task', { title: 'T' }), null);
});

test('the shared space_id filter refuses a negative value on every work tool that uses it', () => {
  for (const name of ['list_lists', 'list_tasks', 'list_sprints', 'list_time_entries']) {
    assert.match(validateArgs(name, { space_id: -1 }) ?? '', /^space_id: /, name);
    assert.equal(validateArgs(name, { space_id: 0 }), null, name);
    assert.equal(validateArgs(name, {}), null, name);
  }
});

test('list_tasks refuses a negative list_id and list_time_entries a negative task_id', () => {
  assert.match(validateArgs('list_tasks', { list_id: -1 }) ?? '', /^list_id: /);
  assert.match(validateArgs('list_time_entries', { task_id: -1 }) ?? '', /^task_id: /);
  assert.equal(validateArgs('list_tasks', { list_id: 0 }), null);
  assert.equal(validateArgs('list_time_entries', { task_id: 0 }), null);
});

test('task id on update_task, delete_task, create_task_comment, log_time, get_task and get_epic_rollup must be at least 1', () => {
  const extra: Record<string, object> = { create_task_comment: { body: 'b' }, log_time: { duration_seconds: 60 } };
  for (const name of ['update_task', 'delete_task', 'create_task_comment', 'log_time', 'get_task', 'get_epic_rollup']) {
    const rest = extra[name] ?? {};
    assert.match(validateArgs(name, { id: -1, ...rest }) ?? '', /^id: /, name);
    assert.match(validateArgs(name, { id: 0, ...rest }) ?? '', /^id: /, name);
    assert.equal(validateArgs(name, { id: 1, ...rest }), null, name);
  }
});

test('sprint_id refuses a negative value but accepts 0 (removes the sprint on update)', () => {
  assert.match(validateArgs('create_task', { title: 'T', sprint_id: -1 }) ?? '', /^sprint_id: /);
  assert.match(validateArgs('update_task', { id: 1, sprint_id: -1 }) ?? '', /^sprint_id: /);
  assert.equal(validateArgs('update_task', { id: 1, sprint_id: 0 }), null);
  assert.equal(validateArgs('create_task', { title: 'T', sprint_id: 0 }), null);
});

test('persona_id and template_id refuse a negative value and accept 0', () => {
  assert.match(validateArgs('create_session', { mode: 'chat', persona_id: -1 }) ?? '', /^persona_id: /);
  assert.match(validateArgs('create_session', { mode: 'chat', template_id: -1 }) ?? '', /^template_id: /);
  assert.equal(validateArgs('create_session', { mode: 'chat', persona_id: 0, template_id: 0 }), null);
});

test('portal_id and generation_id must be at least 1 because the runtime already rejects 0', () => {
  for (const [name, field, rest] of [
    ['list_portal_releases', 'portal_id', {}],
    ['rate_generation', 'generation_id', { id: 'sess_1', rating: 3 }],
  ] as const) {
    assert.match(validateArgs(name, { ...rest, [field]: -1 }) ?? '', new RegExp(`^${field}: `), name);
    assert.match(validateArgs(name, { ...rest, [field]: 0 }) ?? '', new RegExp(`^${field}: `), name);
    assert.equal(validateArgs(name, { ...rest, [field]: 1 }), null, name);
  }
});

test('required path ids of the remaining tools must be at least 1', () => {
  const tools = [
    'update_time_entry', 'delete_time_entry', 'cancel_org_invite', 'publish_portal_release',
    'delete_document', 'delete_webhook', 'get_collection', 'get_webhook', 'list_webhook_deliveries',
  ];
  for (const name of tools) {
    assert.match(validateArgs(name, { id: -1 }) ?? '', /^id: /, name);
    assert.match(validateArgs(name, { id: 0 }) ?? '', /^id: /, name);
    assert.equal(validateArgs(name, { id: 1 }), null, name);
  }
});

test('organization_id is refused when negative on every action tool, and 0 on action tools where the runtime rejects it', () => {
  assert.match(validateArgs('list_org_invites', { organization_id: -1 }) ?? '', /^organization_id: /);
  assert.match(validateArgs('list_org_invites', { organization_id: 0 }) ?? '', /^organization_id: /);
  assert.equal(validateArgs('list_org_invites', { organization_id: 1 }), null);
  assert.match(validateArgs('list_spaces', { organization_id: -1 }) ?? '', /^organization_id: /);
  assert.equal(validateArgs('list_spaces', { organization_id: 0 }), null);
});

test('assignee_persona_id hands a task to an agent on create and update', () => {
  assert.equal(validateArgs('create_task', { title: 'T', list_id: 3, assignee_persona_id: 8 }), null);
  assert.equal(validateArgs('update_task', { id: 5, assignee_persona_id: 0 }), null);
  assert.match(validateArgs('update_task', { id: 5, assignee_persona_id: -1 }) ?? '', /^assignee_persona_id/);
});

test('assignee_ids refuses a negative member id', () => {
  assert.match(validateArgs('create_task', { title: 'T', assignee_ids: [1, -1] }) ?? '', /^assignee_ids/);
  assert.equal(validateArgs('create_task', { title: 'T', assignee_ids: [1, 2] }), null);
});

test('every numeric id-like input property of every registered tool carries a minimum of at least 0', () => {
  const registered = [
    ...registerSearchTools(),
    ...registerDocumentTools(),
    ...registerChatTools(),
    ...registerKnowledgeTools(),
    ...registerImportTools(),
    ...registerWorkTools(),
    ...registerActionTools(),
  ];
  const numeric = (schema: { type?: unknown } | undefined) => schema?.type === 'number' || schema?.type === 'integer';
  const bounded = (schema: { minimum?: unknown } | undefined) => typeof schema?.minimum === 'number' && schema.minimum >= 0;
  const offenders: string[] = [];
  for (const t of registered) {
    const props = (t.inputSchema.properties ?? {}) as Record<string, { type?: unknown; minimum?: unknown; items?: { type?: unknown; minimum?: unknown } }>;
    for (const [name, schema] of Object.entries(props)) {
      const idLike = name === 'id' || name.endsWith('_id');
      if (idLike && numeric(schema) && !bounded(schema)) offenders.push(`${t.name}.${name}`);
      if (name.endsWith('_ids') && schema.type === 'array' && numeric(schema.items) && !bounded(schema.items)) offenders.push(`${t.name}.${name}[]`);
    }
  }
  assert.deepEqual(offenders, [], `id-like properties without minimum >= 0:\n${offenders.join('\n')}`);
});

test('collection_id on chat, list_documents, create_document and search_docs refuses a negative value and accepts 0', () => {
  const required: Record<string, object> = { chat: { message: 'hi' }, create_document: { title: 't', content: 'c' }, search_docs: { query: 'q' } };
  for (const name of ['chat', 'list_documents', 'create_document', 'search_docs']) {
    const rest = required[name] ?? {};
    assert.match(validateArgs(name, { ...rest, collection_id: -1 }) ?? '', /^collection_id: /, name);
    assert.equal(validateArgs(name, { ...rest, collection_id: 0 }), null, name);
  }
});

test('import tools refuse a negative organization_id and accept 0', () => {
  const required: Record<string, object> = {
    import_structure: { spaces: [] },
    import_tasks: { tasks: [] },
    import_relationships: { relationships: [] },
    import_attachments: { attachments: [] },
    import_docs: { docs: [] },
  };
  for (const [name, rest] of Object.entries(required)) {
    assert.match(validateArgs(name, { ...rest, organization_id: -1 }) ?? '', /^organization_id: /, name);
    assert.equal(validateArgs(name, { ...rest, organization_id: 0 }), null, name);
  }
});

test('get_persona id must be at least 1', () => {
  assert.match(validateArgs('get_persona', { id: -1 }) ?? '', /^id: /);
  assert.match(validateArgs('get_persona', { id: 0 }) ?? '', /^id: /);
  assert.equal(validateArgs('get_persona', { id: 1 }), null);
});
