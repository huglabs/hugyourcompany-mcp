import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { hints } from '../types.js';
import { documentId, sessionId } from './actions.js';

const organization_id = {
  type: 'number',
  minimum: 0,
  description:
    'Optional: organization to read. Defaults to the key\'s organization. You must be a member of it, otherwise the call fails with 403.',
};
const page = { type: 'number', description: 'Page, starting at 1' };
const per_page = { type: 'number', description: 'Items per page (default 50, max 100)' };
const space_id = { type: 'number', minimum: 0, description: 'Optional: only this space (id from list_spaces). A space outside the organization is 404.' };
const id = { type: 'number', minimum: 1, description: 'Task id' };
const limit = { type: 'number', description: 'Items per page (max 100)' };
const cursor = { type: 'string', description: 'Cursor from the previous page' };

interface WorkRoute {
  path: (args: Record<string, unknown>) => string;
  query: string[];
}

const taskPath = (suffix: string) => (args: Record<string, unknown>) => {
  const taskId = Number(args.id);
  if (!Number.isInteger(taskId) || taskId <= 0) throw new Error('id must be a positive integer');
  return `/tasks/${taskId}${suffix}`;
};

const positiveId = (value: unknown) => {
  const n = Number(value);
  if (value === '' || value == null || !Number.isInteger(n) || n <= 0) throw new Error('id must be a positive integer');
  return n;
};

const skillSlug = (value: unknown) => {
  const v = String(value ?? '').trim();
  if (!v || v.length > 100 || /[/?#]/.test(v)) throw new Error('slug must be a skill slug from your skills list');
  return encodeURIComponent(v);
};

const conversationId = (value: unknown) => {
  const v = String(value);
  if (!/^(conv_)?[1-9]\d*$/.test(v)) throw new Error('id must look like conv_9 or 9');
  return v;
};

/** Read-only GET tools: tool name -> backend route and the query params it forwards. */
export const WORK_ROUTES: Record<string, WorkRoute> = {
  list_organizations: { path: () => '/organizations', query: [] },
  list_org_members: { path: () => '/organization/members', query: ['organization_id'] },
  whoami: { path: () => '/user/me', query: [] },
  list_spaces: { path: () => '/spaces', query: ['page', 'per_page', 'organization_id'] },
  list_lists: { path: () => '/lists', query: ['space_id', 'page', 'per_page', 'organization_id'] },
  list_tasks: {
    path: () => '/tasks',
    query: ['space_id', 'list_id', 'status', 'assignee', 'page', 'per_page', 'organization_id'],
  },
  get_task: { path: taskPath(''), query: ['organization_id'] },
  get_epic_rollup: { path: taskPath('/rollup'), query: ['organization_id'] },
  list_sprints: { path: () => '/sprints', query: ['space_id', 'status', 'page', 'per_page', 'organization_id'] },
  list_time_entries: { path: () => '/time-entries', query: ['space_id', 'task_id', 'page', 'per_page', 'organization_id'] },
  list_document_comments: { path: (a) => `/documents/${documentId(a.id)}/comments`, query: ['organization_id'] },
  get_collection: { path: (a) => `/collections/${positiveId(a.id)}`, query: [] },
  list_conversations: { path: () => '/conversations', query: ['limit', 'cursor'] },
  get_conversation: { path: (a) => `/conversations/${conversationId(a.id)}`, query: [] },
  get_session: { path: (a) => `/sessions/${sessionId(a.id)}`, query: [] },
  get_webhook: { path: (a) => `/webhooks/${positiveId(a.id)}`, query: [] },
  list_webhook_deliveries: { path: (a) => `/webhooks/${positiveId(a.id)}/deliveries`, query: ['limit', 'cursor'] },
  rag_status: { path: () => '/chat/rag/status', query: [] },
  agent_me: { path: () => '/agents/me', query: ['organization_id'] },
  load_skill: { path: (a) => `/agents/me/skills/${skillSlug(a.slug)}`, query: [] },
  list_memories: { path: () => '/agents/me/memories', query: [] },
  inbox_lite: { path: () => '/agents/inbox', query: ['organization_id'] },
  list_runs: { path: () => '/agents/runs', query: ['status', 'kind', 'page', 'per_page', 'organization_id'] },
  get_run: { path: (a) => `/agents/runs/${positiveId(a.id)}`, query: ['after', 'limit', 'organization_id'] },
  list_routines: { path: () => '/agents/routines', query: ['organization_id'] },
};

export function registerWorkTools(): Tool[] {
  const tool = (name: string, description: string, properties: Record<string, object>, required: string[] = []): Tool => ({
    name,
    description,
    inputSchema: { type: 'object', properties, required },
    annotations: hints('read'),
  });

  return [
    tool('list_organizations', 'List the organizations you belong to. Use the id as organization_id in the other tools.', {}),
    tool('list_org_members', 'List the members (id, name, email) of an organization you belong to. Use the id to find a user, for example as assignee.', { organization_id }),
    tool('whoami', 'Show who the API key acts as: user id, name, email, default organization id and the key\'s scopes. Works with any valid key.', {}),
    tool('list_spaces', 'List the spaces of an organization (containers of folders and lists; a space is never a team). Use the id as space_id in list_lists, list_tasks, list_sprints and list_time_entries.', { page, per_page, organization_id }),
    tool('list_lists', 'List the task lists of an organization, optionally of one space (directly or through its folders). A list belongs to a space, never to a team.', {
      space_id,
      page,
      per_page,
      organization_id,
    }),
    tool('list_tasks', 'List tasks of an organization, filtered by space, list, status or assignee. Each task carries its space_id and task_code.', {
      space_id,
      list_id: { type: 'number', minimum: 0 },
      status: { type: 'string', description: 'pending, in_progress, completed, cancelled, or a board column key' },
      assignee: { type: 'string', description: 'A user id, or "me"' },
      page,
      per_page,
      organization_id,
    }),
    tool('get_task', 'Get one task with notes, subtasks and time spent.', { id, organization_id }, ['id']),
    tool('get_epic_rollup', 'Progress rollup (status counts, story points, time) of a task and its subtasks.', { id, organization_id }, ['id']),
    tool('list_sprints', 'List the sprints of an organization, optionally of one space. Each sprint carries its space_id.', {
      space_id,
      status: { type: 'string', enum: ['planning', 'active', 'completed', 'cancelled'] },
      page,
      per_page,
      organization_id,
    }),
    tool('list_time_entries', 'List time entries, optionally of one space or one task.', {
      space_id,
      task_id: { type: 'number', minimum: 0 },
      page,
      per_page,
      organization_id,
    }),
    tool('list_document_comments', 'List the comment threads (with replies) of a document you can read.', { id: { type: 'string', description: 'Document id, e.g. doc_0123456789abcdef01234567' }, organization_id }, ['id']),
    tool('get_collection', 'Get one document collection by id (from list_collections).', { id: { type: 'number', minimum: 1, description: 'Collection id' } }, ['id']),
    tool('list_conversations', 'List your AI chat conversations, newest first. Pass the returned cursor to get the next page.', { limit, cursor }),
    tool('get_conversation', 'Get one chat conversation with its messages.', { id: { type: 'string', description: 'Conversation id: conv_9 or 9' } }, ['id']),
    tool('get_session', 'Get one AI generation session with its generations.', { id: { type: 'string', description: 'Session id: sess_12 or 12 (from list_sessions)' } }, ['id']),
    tool('get_webhook', 'Get one webhook (url, events, enabled). The signing secret is never returned.', { id: { type: 'number', minimum: 1, description: 'Webhook id (from list_webhooks)' } }, ['id']),
    tool('list_webhook_deliveries', 'List recent delivery attempts of a webhook, with status and response code.', { id: { type: 'number', minimum: 1, description: 'Webhook id' }, limit, cursor }, ['id']),
    tool('rag_status', 'Status of the knowledge-base (RAG) index: whether documents are indexed and ready for chat.', {}),
    tool('agent_me', 'Who you are as an agent: your persona, trust level, delegation, budget and this month\'s usage, and the person you act for.', { organization_id }),
    tool('load_skill', 'Read the full instructions of one of your skills, by the slug in the skills list of your instructions. Call it before work that matches the skill\'s description and follow what it says.', {
      slug: { type: 'string', description: 'The skill\'s slug, e.g. release-notes' },
    }, ['slug']),
    tool('list_memories', 'Read your saved persistent memory notes and current character budget usage. Works only with an agent\'s key.', {}),
    tool('inbox_lite', 'What waits on you: pending decisions of the person the key represents, and runs of this agent waiting for someone.', { organization_id }),
    tool('list_runs', 'List the agent runs you can see, newest first.', {
      status: { type: 'string', enum: ['queued', 'running', 'waiting_human', 'succeeded', 'failed', 'cancelled'] },
      kind: { type: 'string', enum: ['smart_flow', 'pipeline', 'flow_step', 'task_agent', 'subagent'] },
      page,
      per_page,
      organization_id,
    }),
    tool('get_run', 'Get one agent run with its timeline of events. Pass after (the last seq you saw) to read only newer events.', {
      id: { type: 'number', minimum: 1, description: 'Run id (from list_runs)' },
      after: { type: 'number', minimum: 0, description: 'Only events after this seq' },
      limit: { type: 'number', minimum: 1, description: 'Max events to return' },
      organization_id,
    }, ['id']),
    tool('list_routines', 'List the agent routines (scheduled or on-demand jobs) you can see. Use the id in trigger_routine.', { organization_id }),
  ];
}
