import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { hints, type HintKind } from '../types.js';

type Args = Record<string, unknown>;

interface ActionRoute {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: (args: Args) => string;
  body?: (args: Args, ctx: { approved: boolean }) => unknown;
  /** Destructive or outward-facing: needs a human approval, never a model-supplied argument. */
  confirm?: boolean;
  /** Only makes sense inside an agent run started by the bridge, which names the run to the client. */
  inRun?: boolean;
}

const intId = (value: unknown, label = 'id') => {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${label} must be a positive integer`);
  return n;
};

const without = (args: Args, ...keys: string[]) =>
  Object.fromEntries(Object.entries(args).filter(([k]) => !keys.includes(k)));
const org = (a: Args) => (a.organization_id == null ? '' : `?organization_id=${intId(a.organization_id, 'organization_id')}`);
const organization_id = {
  type: 'number',
  minimum: 1,
  description: "Optional: organization to act in. Defaults to the key's organization. You must be a member, otherwise 403.",
};
const qs = (a: Args, ...keys: string[]) => {
  const p = new URLSearchParams();
  for (const k of keys) if (a[k] != null) p.set(k, String(k === 'portal_id' || k === 'organization_id' ? intId(a[k], k) : a[k]));
  const q = p.toString();
  return q ? `?${q}` : '';
};
const bodyOf = (a: Args) => without(a, 'confirm', 'approve_write', 'organization_id', 'id');

export const sessionId = (value: unknown) => {
  const v = String(value);
  if (!/^(sess_)?\d+$/.test(v)) throw new Error('id must look like sess_12 or 12');
  return v;
};

const conversationId = (value: unknown) => {
  const v = String(value);
  if (!/^(conv_)?[1-9]\d*$/.test(v)) throw new Error('id must look like conv_9 or 9');
  return v;
};

export const documentId = (value: unknown) => {
  const v = String(value);
  if (!/^doc_[0-9a-f]{24}$/.test(v)) throw new Error('id must be a document id like doc_ followed by 24 hex characters');
  return v;
};

const webhookId = (value: unknown) => {
  const v = String(value);
  if (!/^(wh_)?[1-9]\d*$/.test(v)) throw new Error('id must look like wh_4 or 4');
  return v;
};

const rateBody = (a: Args) => {
  const rating = a.rating;
  if (typeof rating !== 'number' || !Number.isInteger(rating) || rating < 1 || rating > 5) throw new Error('rating must be an integer from 1 to 5');
  return { generation_id: intId(a.generation_id, 'generation_id'), rating, ...(a.feedback != null ? { feedback: a.feedback } : {}) };
};

const WEBHOOK_EVENTS = [
  'document.created',
  'document.updated',
  'document.published',
  'document.deleted',
  'conversation.created',
  'conversation.completed',
  'workflow.completed',
  'content.generated',
];

const composioBody = (a: Args, ctx: { approved: boolean }) => ({ ...bodyOf(a), approve_write: ctx.approved });

const decision = (value: unknown) => {
  if (value !== 'approve' && value !== 'reject') throw new Error('decision must be approve or reject');
  return value;
};

const askBody = (mode: 'question' | 'confirmation') => (a: Args) => {
  if (typeof a.question !== 'string' || !a.question.trim()) throw new Error('question must be a non-empty string');
  return { mode, question: a.question };
};

const memoryBody = (a: Args) => {
  const action = a.action;
  if (action !== 'add' && action !== 'replace' && action !== 'remove') {
    throw new Error('action must be add, replace or remove');
  }
  const body: Record<string, unknown> = { action };
  if (action === 'replace' || action === 'remove') body.id = intId(a.id);
  if (action === 'add' || action === 'replace') {
    if (typeof a.content !== 'string' || !a.content.trim()) throw new Error('content must be a non-empty string');
    body.content = a.content;
  }
  return body;
};

/** Write tools: tool name -> backend call. Org scoping is enforced by the backend, never by a client-supplied id. */
export const ACTION_ROUTES: Record<string, ActionRoute> = {
  create_task: { method: 'POST', path: (a) => `/tasks${org(a)}`, body: bodyOf },
  update_task: { method: 'PATCH', path: (a) => `/tasks/${intId(a.id)}${org(a)}`, body: bodyOf },
  delete_task: { method: 'DELETE', path: (a) => `/tasks/${intId(a.id)}${org(a)}`, confirm: true },
  create_sprint: { method: 'POST', path: (a) => `/sprints${org(a)}`, body: bodyOf },
  create_space: { method: 'POST', path: (a) => `/spaces${org(a)}`, body: bodyOf },
  create_list: { method: 'POST', path: (a) => `/lists${org(a)}`, body: bodyOf },
  create_task_comment: { method: 'POST', path: (a) => `/tasks/${intId(a.id)}/comments${org(a)}`, body: bodyOf },
  log_time: { method: 'POST', path: (a) => `/tasks/${intId(a.id)}/time-entries${org(a)}`, body: bodyOf },
  update_time_entry: { method: 'PATCH', path: (a) => `/time-entries/${intId(a.id)}${org(a)}`, body: bodyOf },
  delete_time_entry: { method: 'DELETE', path: (a) => `/time-entries/${intId(a.id)}${org(a)}`, confirm: true },
  create_document_comment: { method: 'POST', path: (a) => `/documents/${documentId(a.id)}/comments${org(a)}`, body: bodyOf },
  list_sessions: { method: 'GET', path: () => '/sessions' },
  create_session: { method: 'POST', path: () => '/sessions', body: (a) => without(a, 'confirm', 'approve_write') },
  generate_in_session: {
    method: 'POST',
    path: (a) => `/sessions/${sessionId(a.id)}/generate`,
    body: (a) => bodyOf(a),
    confirm: true,
  },
  archive_session: { method: 'DELETE', path: (a) => `/sessions/${sessionId(a.id)}`, confirm: true },
  list_org_invites: { method: 'GET', path: (a) => `/organization/invites${org(a)}` },
  create_org_invite: { method: 'POST', path: (a) => `/organization/invites${org(a)}`, body: bodyOf, confirm: true },
  cancel_org_invite: { method: 'DELETE', path: (a) => `/organization/invites/${intId(a.id)}${org(a)}`, confirm: true },
  list_portal_releases: { method: 'GET', path: (a) => `/portal/releases${qs(a, 'portal_id', 'status', 'organization_id')}` },
  publish_portal_release: { method: 'POST', path: (a) => `/portal/releases/${intId(a.id)}/publish${org(a)}`, confirm: true },
  list_composio_connections: { method: 'GET', path: (a) => `/integrations/composio/connections${org(a)}` },
  execute_composio_tool: { method: 'POST', path: (a) => `/integrations/composio/execute${org(a)}`, body: composioBody, confirm: true },
  delete_document: { method: 'DELETE', path: (a) => `/documents/${intId(a.id)}`, confirm: true },
  list_webhooks: { method: 'GET', path: () => '/webhooks' },
  create_webhook: { method: 'POST', path: () => '/webhooks', body: (a) => without(a, 'confirm', 'approve_write'), confirm: true },
  delete_webhook: { method: 'DELETE', path: (a) => `/webhooks/${intId(a.id)}`, confirm: true },
  delete_conversation: { method: 'DELETE', path: (a) => `/conversations/${conversationId(a.id)}`, confirm: true },
  rate_generation: { method: 'POST', path: (a) => `/sessions/${sessionId(a.id)}/rate`, body: rateBody },
  update_webhook: {
    method: 'PATCH',
    path: (a) => `/webhooks/${webhookId(a.id)}`,
    body: (a) => without(a, 'confirm', 'approve_write', 'id'),
    confirm: true,
  },
  test_webhook: { method: 'POST', path: (a) => `/webhooks/${webhookId(a.id)}/test`, confirm: true },
  rag_index: { method: 'POST', path: () => '/chat/rag/index', confirm: true },
  run_context: { method: 'GET', path: () => '/agents/runs/current', inRun: true },
  cancel_run: { method: 'POST', path: (a) => `/agents/runs/${intId(a.id)}/cancel${org(a)}` },
  retry_run: { method: 'POST', path: (a) => `/agents/runs/${intId(a.id)}/retry${org(a)}` },
  trigger_routine: { method: 'POST', path: (a) => `/agents/routines/${intId(a.id)}/run${org(a)}` },
  decide_approval: {
    method: 'POST',
    path: (a) => `/agents/approvals/${intId(a.id)}/${decision(a.decision)}${org(a)}`,
    body: (a) => (a.comment == null ? undefined : { comment: a.comment }),
  },
  answer_question: { method: 'POST', path: (a) => `/agents/approvals/${intId(a.id)}/answer${org(a)}`, body: (a) => ({ answer: a.answer }) },
  ask_user: { method: 'POST', path: () => '/agents/runs/current/ask', body: askBody('question'), inRun: true },
  request_confirmation: { method: 'POST', path: () => '/agents/runs/current/ask', body: askBody('confirmation'), inRun: true },
  memory: { method: 'POST', path: () => '/agents/me/memories', body: memoryBody },
};

export function registerActionTools(): Tool[] {
  const tool = (name: string, description: string, properties: Record<string, object>, required: string[] = []): Tool => ({
    name,
    description,
    inputSchema: { type: 'object', properties, required },
  });

  const taskFields = {
    title: { type: 'string' },
    description: { type: 'string' },
    priority: { type: 'string', description: 'urgent, high, normal or low' },
    due_at: { type: 'string', description: 'RFC 3339 or YYYY-MM-DD' },
    sprint_id: { type: 'number', minimum: 0, description: 'Sprint of the organization; 0 on update removes it. Subtasks inherit the parent\'s sprint' },
    assignee_ids: { type: 'array', items: { type: 'number', minimum: 0 }, description: 'Must all be active members of the organization' },
    assignee_persona_id: {
      type: 'number',
      minimum: 0,
      description:
        'An agent of the organization takes the task instead of people and starts working on it (a run begins). A task never has both; on update, 0 takes the task from the agent',
    },
  };
  const taskId = { type: 'number', minimum: 1, description: 'Task id' };

  const tools: Tool[] = [
    tool(
      'create_task',
      'Create a task in a list (or as a subtask via parent_id). The list decides the space and the task gets its code (e.g. COM-12) from it; there is no space_id on write. Emails and notifies the assignees.',
      { ...taskFields, list_id: { type: 'number', minimum: 0, description: 'List of the organization; required unless parent_id is given' }, parent_id: { type: 'number', minimum: 0 }, organization_id },
      ['title']
    ),
    tool(
      'update_task',
      'Update a task. Only the fields you send change; an empty due_at/start_date clears it and assignee_ids replaces the set. Notifies the people responsible.',
      { id: taskId, ...taskFields, status: { type: 'string', description: 'pending, in_progress, completed or cancelled' }, start_date: { type: 'string' }, organization_id },
      ['id']
    ),
    tool('delete_task', 'Permanently delete a task and its subtasks. Only the creator or an organization admin can.', { id: taskId, organization_id }, ['id']),
    tool(
      'create_sprint',
      'Create a sprint in the organization. space_id is optional (you must have access to the space); dates are YYYY-MM-DD or RFC 3339. If the result carries a warning, the sprint was created but its auto-next automation was not saved.',
      {
        name: { type: 'string' },
        goal: { type: 'string' },
        start_date: { type: 'string', description: 'YYYY-MM-DD or RFC 3339' },
        end_date: { type: 'string', description: 'YYYY-MM-DD or RFC 3339' },
        capacity: { type: 'number' },
        custom_columns: { type: 'array', items: { type: 'string' } },
        space_id: { type: 'number', minimum: 0 },
        folder_id: { type: 'number', minimum: 0 },
        auto_next: { type: 'boolean', description: 'Start the next sprint automatically when this one ends' },
        organization_id,
      },
      ['name']
    ),
    tool(
      'create_space',
      'Create a space (a container, never a team) in the organization. private makes it visible only to you until shared; color defaults to the platform default.',
      { name: { type: 'string' }, color: { type: 'string', description: 'Hex colour, e.g. #6366f1' }, icon: { type: 'string' }, private: { type: 'boolean' }, organization_id },
      ['name']
    ),
    tool(
      'create_list',
      'Create a list. space_id is optional (you must have access to the space); folder is the folder name inside the space.',
      { name: { type: 'string' }, description: { type: 'string' }, icon: { type: 'string' }, color: { type: 'string', description: 'Hex colour' }, folder: { type: 'string' }, space_id: { type: 'number', minimum: 0 }, organization_id },
      ['name']
    ),
    tool('create_task_comment', 'Comment on a task. Notifies the people responsible.', { id: taskId, body: { type: 'string' }, organization_id }, ['id', 'body']),
    tool(
      'log_time',
      'Log time on a task.',
      { id: taskId, duration_seconds: { type: 'number' }, started_at: { type: 'string', description: 'RFC 3339; defaults to now minus the duration' }, billable: { type: 'boolean' }, note: { type: 'string' }, organization_id },
      ['id', 'duration_seconds']
    ),
    tool(
      'create_document_comment',
      'Comment on a document. id is the document public id (doc_ followed by 24 hex characters).',
      { id: { type: 'string', description: 'Document id, e.g. doc_0123456789abcdef01234567' }, content: { type: 'string' }, selected_text: { type: 'string' }, selection_start: { type: 'number' }, selection_end: { type: 'number' }, organization_id },
      ['id', 'content']
    ),
    tool(
      'update_time_entry',
      'Change a time entry. Only the fields you send change. Only its owner or an organization admin can; a running entry cannot be updated.',
      { id: { type: 'number', minimum: 1, description: 'Time entry id (from list_time_entries)' }, started_at: { type: 'string', description: 'RFC 3339' }, duration_seconds: { type: 'number' }, billable: { type: 'boolean' }, note: { type: 'string' }, organization_id },
      ['id']
    ),
    tool(
      'delete_time_entry',
      'Delete a time entry. Only its owner or an organization admin can. Needs human approval.',
      { id: { type: 'number', minimum: 1, description: 'Time entry id (from list_time_entries)' }, organization_id },
      ['id']
    ),
    tool('list_sessions', 'List your AI content-generation sessions.', {}),
    tool(
      'create_session',
      'Start an AI content-generation session (costs nothing until you generate).',
      {
        mode: { type: 'string', enum: ['chat', 'template', 'hybrid'] },
        persona_id: { type: 'number', minimum: 0 },
        template_id: { type: 'number', minimum: 0 },
        context_document_ids: { type: 'array', items: { type: 'string' } },
      },
      ['mode']
    ),
    tool(
      'generate_in_session',
      'Generate content with AI in a session. Spends AI credits, so it needs human approval.',
      { id: { type: 'string', description: 'Session id, e.g. sess_12' }, input: { type: 'string' }, variables: { type: 'object' } },
      ['id']
    ),
    tool('archive_session', 'Archive a session.', { id: { type: 'string', description: 'Session id, e.g. sess_12' } }, ['id']),
    tool('list_org_invites', 'List the invitations of an organization you administer.', { organization_id }),
    tool(
      'create_org_invite',
      'Invite someone by e-mail to an organization you administer. They join as a regular member; elevated roles are refused. Sends an e-mail, so it needs human approval.',
      { email: { type: 'string' }, role: { type: 'string', enum: ['member'] }, organization_id },
      ['email']
    ),
    tool('cancel_org_invite', 'Cancel a pending invitation.', { id: { type: 'number', minimum: 1 }, organization_id }, ['id']),
    tool('list_portal_releases', 'List client-portal releases of an organization you administer.', {
      portal_id: { type: 'number', minimum: 1 },
      status: { type: 'string' },
      organization_id,
    }),
    tool(
      'publish_portal_release',
      'Publish a portal release, which becomes visible to external clients. Needs human approval.',
      { id: { type: 'number', minimum: 1 }, organization_id },
      ['id']
    ),
    tool('list_composio_connections', 'List your connected Composio integrations in an organization you administer.', { organization_id }),
    tool(
      'execute_composio_tool',
      'Run a Composio tool (e.g. SLACK_...) on a connected third-party account. Acts on an external system, so it needs human approval; the backend decides whether the tool is a read or a write and refuses writes that were not approved (422).',
      {
        tool: { type: 'string', description: 'Tool slug, e.g. SLACK_SEND_MESSAGE' },
        params: { type: 'object' },
        organization_id,
      },
      ['tool']
    ),
    tool('delete_document', 'Permanently delete a document. Irreversible.', { id: { type: 'number', minimum: 1 } }, ['id']),
    tool('list_webhooks', 'List the webhooks you can manage.', {}),
    tool(
      'create_webhook',
      'Create a webhook that sends platform events to a URL.',
      {
        name: { type: 'string' },
        url: { type: 'string' },
        events: {
          type: 'array',
          items: { type: 'string', enum: WEBHOOK_EVENTS },
        },
      },
      ['name', 'url', 'events']
    ),
    tool('delete_webhook', 'Delete a webhook.', { id: { type: 'number', minimum: 1 } }, ['id']),
    tool(
      'delete_conversation',
      'Delete one of your chat conversations (soft delete). Only the owner can. Needs human approval.',
      { id: { type: 'string', description: 'Conversation id: conv_9 or 9' } },
      ['id']
    ),
    tool(
      'rate_generation',
      'Rate a generation of an AI session from 1 to 5, optionally with feedback. The generation must belong to the session.',
      {
        id: { type: 'string', description: 'Session id, e.g. sess_12' },
        generation_id: { type: 'number', minimum: 1 },
        rating: { type: 'number', description: 'Integer from 1 to 5' },
        feedback: { type: 'string' },
      },
      ['id', 'generation_id', 'rating']
    ),
    tool(
      'update_webhook',
      'Update a webhook. Changing the URL redirects platform events to another server, so it needs human approval. Only the fields you send change.',
      {
        id: { type: 'string', description: 'Webhook id: wh_4 or 4' },
        name: { type: 'string' },
        url: { type: 'string', description: 'https only; private networks are refused' },
        events: { type: 'array', items: { type: 'string', enum: WEBHOOK_EVENTS } },
        enabled: { type: 'boolean' },
      },
      ['id']
    ),
    tool(
      'test_webhook',
      'Send a test delivery to the webhook URL now. Calls an external server, so it needs human approval.',
      { id: { type: 'string', description: 'Webhook id: wh_4 or 4' } },
      ['id']
    ),
    tool(
      'rag_index',
      'Index your documents into the knowledge base (RAG) so chat can use them. Expensive, so it needs human approval. Needs both ai:chat and docs:read.',
      {}
    ),
    tool('run_context', 'The agent run you are working in and its task. Only available inside an agent run started by the bridge.', {}),
    tool('cancel_run', 'Cancel an agent run that is queued, running or waiting for someone.', { id: { type: 'number', minimum: 1, description: 'Run id (from list_runs)' }, organization_id }, ['id']),
    tool('retry_run', 'Start a failed or cancelled agent run again, as a new run.', { id: { type: 'number', minimum: 1, description: 'Run id (from list_runs)' }, organization_id }, ['id']),
    tool(
      'trigger_routine',
      'Run an agent routine now. When your trust level does not cover it, nothing runs yet: the result is {status: "approval_requested", approval_id} and a person decides in the Inbox. Tell the user that it is waiting for approval; do not retry.',
      { id: { type: 'number', minimum: 1, description: 'Routine id (from list_routines)' }, organization_id },
      ['id']
    ),
    tool(
      'decide_approval',
      'Approve or reject a pending request in your Inbox (from inbox_lite). For people\'s keys only; an agent cannot decide approvals.',
      {
        id: { type: 'number', minimum: 1, description: 'Approval request id' },
        decision: { type: 'string', enum: ['approve', 'reject'] },
        comment: { type: 'string', description: 'Optional reason, shown with the decision' },
        organization_id,
      },
      ['id', 'decision']
    ),
    tool(
      'answer_question',
      'Answer an agent\'s question waiting in your Inbox (from inbox_lite); its run resumes with the answer. For people\'s keys only.',
      { id: { type: 'number', minimum: 1, description: 'Approval request id of the question' }, answer: { type: 'string' }, organization_id },
      ['id', 'answer']
    ),
    tool(
      'ask_user',
      'Ask the person who started this run a question, posted on the task. After it returns, end your turn now: the answer comes in the next turn. Only one question per turn. Only available inside an agent run started by the bridge.',
      { question: { type: 'string' } },
      ['question']
    ),
    tool(
      'request_confirmation',
      'Ask the person who started this run to confirm before you go on (yes or no), posted on the task. After it returns, end your turn now: the answer comes in the next turn, and a no cancels the run. Only one question per turn. Only available inside an agent run started by the bridge.',
      { question: { type: 'string', description: 'What you are about to do and why' } },
      ['question']
    ),
    tool(
      'memory',
      'Save, replace, or remove one note in your persistent memory (up to 500 characters per note, 2,200 total). Works only with an agent\'s key. When confirmation is enabled for memory, returns {status: "pending_approval", approval_id}.',
      {
        action: { type: 'string', enum: ['add', 'replace', 'remove'], description: 'Operation to perform on your memory notes' },
        id: { type: 'number', minimum: 1, description: 'Note id (from [#id] in Your memory or list_memories); required for replace and remove' },
        content: { type: 'string', description: 'Concise note text, up to 500 characters; required for add and replace' },
      },
      ['action']
    ),
  ];

  return tools.map((t) => {
    const kind: HintKind = ACTION_ROUTES[t.name].method === 'GET' ? 'read' : DESTRUCTIVE.has(t.name) ? 'destructive' : 'write';
    return { ...t, annotations: hints(kind, OPEN_WORLD.has(t.name)) };
  });
}

const DESTRUCTIVE = new Set(['delete_task', 'delete_document', 'delete_webhook', 'archive_session', 'cancel_org_invite', 'delete_conversation', 'delete_time_entry']);
const OPEN_WORLD = new Set([
  'execute_composio_tool',
  'create_org_invite',
  'create_webhook',
  'publish_portal_release',
  'generate_in_session',
  'update_webhook',
  'test_webhook',
]);

const clip = (v: unknown) => {
  const t = typeof v === 'string' ? v : JSON.stringify(v);
  return t.length > 200 ? `${t.slice(0, 200)}...` : t;
};

const SENSITIVE = /token|secret|password|key|authorization/i;

export function describeForApproval(name: string, args: Args): string {
  const shown = Object.entries(without(args, 'confirm', 'approve_write'))
    .filter(([k]) => !SENSITIVE.test(k))
    .map(([k, v]) => `${k}=${clip(v)}`);
  return shown.length ? `${name} (${shown.join(', ')})` : name;
}

export type Approve = (message: string) => Promise<boolean>;

/** ponytail: MCP_UNSAFE_MODEL_CONFIRM is a dev-only opt-out that trusts the model's own confirm argument. */
const unsafeModelConfirm = () => process.env.MCP_UNSAFE_MODEL_CONFIRM === 'true';

export async function requireApproval(name: string, action: ActionRoute, input: Args, approve?: Approve): Promise<boolean> {
  if (!action.confirm) return false;
  if (unsafeModelConfirm()) {
    if (input.confirm !== true) throw new Error(`${name} needs confirm: true. Ask the user to confirm first.`);
    return true;
  }
  if (!approve) {
    throw new Error(`${name}: this action needs human approval, which this client/transport cannot provide; do it in the web app`);
  }
  if (!(await approve(describeForApproval(name, input)))) throw new Error(`${name}: the user did not approve`);
  return true;
}

export async function runAction(
  name: string,
  input: Args,
  client: { send(method: string, path: string, body?: unknown): Promise<unknown>; runId?: string },
  approve?: Approve
): Promise<unknown> {
  const action = ACTION_ROUTES[name];
  if (action.inRun && !client.runId) throw new Error(`${name} is only available inside an agent run (bridge)`);
  const approved = await requireApproval(name, action, input, approve);
  const writeOk = approved && (!unsafeModelConfirm() || input.approve_write === true);
  return client.send(action.method, action.path(input), action.body?.(input, { approved: writeOk }));
}
