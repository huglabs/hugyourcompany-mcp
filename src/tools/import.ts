import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { hints } from '../types.js';

const organization_id = {
  type: 'number',
  minimum: 0,
  description:
    "Optional: organization to import into. Defaults to the organization of the API key. The key's user must administer it.",
};

const status = {
  type: 'object',
  description: 'ClickUp status of the list or task',
  properties: {
    name: { type: 'string' },
    color: { type: 'string' },
    category: { type: 'string', enum: ['todo', 'active', 'done', 'closed'] },
  },
  required: ['name'],
};

const list = {
  type: 'object',
  properties: {
    external_id: { type: 'string', description: 'ClickUp list id' },
    name: { type: 'string' },
    color: { type: 'string' },
    icon: { type: 'string' },
    archived: { type: 'boolean' },
    private: { type: 'boolean' },
    member_emails: { type: 'array', items: { type: 'string' }, description: 'Who may open it when private' },
    statuses: { type: 'array', items: status },
    sprint: {
      type: 'object',
      description:
        "Only for a list inside a folder with kind 'sprint': makes it a Sprint (its statuses become the board columns) instead of a plain list. Tasks use this list's external_id as list_external_id.",
      properties: {
        start_date: { type: 'string', description: 'YYYY-MM-DD or RFC 3339' },
        end_date: { type: 'string', description: 'YYYY-MM-DD or RFC 3339' },
      },
      required: ['start_date', 'end_date'],
    },
  },
  required: ['external_id', 'name'],
};

/**
 * Tools that move ClickUp data into the platform. Everything is keyed by the ClickUp id, so a call can be
 * repeated safely. Order: import_structure, import_tasks (parents before children are not required across
 * calls, but a parent must have been imported), import_relationships, import_attachments.
 */
export function registerImportTools(): Tool[] {
  return [
    {
      name: 'import_structure',
      description:
        'Migration from ClickUp, step 1. Creates or updates spaces (containers of the organization, never teams), folders and lists, with their statuses and who may open the private ones. Returns the platform id of each external id. Max 20 spaces per call. Re-running updates instead of duplicating.',
      annotations: hints('write'),
      inputSchema: {
        type: 'object',
        properties: {
          organization_id,
          spaces: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                external_id: { type: 'string', description: 'ClickUp space id' },
                name: { type: 'string' },
                color: { type: 'string' },
                icon: { type: 'string' },
                private: { type: 'boolean' },
                folders: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      external_id: { type: 'string', description: 'ClickUp folder id' },
                      name: { type: 'string' },
                      color: { type: 'string' },
                      icon: { type: 'string' },
                      private: { type: 'boolean' },
                      parent_external_id: { type: 'string', description: 'ClickUp id of the folder this one is nested in; send the parent folder earlier in the same call or before' },
                      kind: { type: 'string', enum: ['sprint'], description: "'sprint' for a folder of sprints (ClickUp sprint folder); omit for a plain folder" },
                      member_emails: { type: 'array', items: { type: 'string' } },
                      lists: { type: 'array', items: list },
                    },
                    required: ['external_id', 'name'],
                  },
                },
                lists: { type: 'array', items: list, description: 'Lists that sit in no folder' },
              },
              required: ['external_id', 'name'],
            },
          },
        },
        required: ['spaces'],
      },
    },
    {
      name: 'import_tasks',
      description:
        'Migration from ClickUp, step 2 (after import_structure). Creates or updates up to 100 tasks per call, each with its checklists, comments and time entries, keeping original dates and authors (matched by e-mail; unmatched people are returned in unresolved_users and their work goes to the key owner). No e-mail, automation or activity is triggered. A task whose list or parent was not imported is reported in errors and skipped. Subtasks need parent_external_id of a task imported before.',
      annotations: hints('write'),
      inputSchema: {
        type: 'object',
        properties: {
          organization_id,
          tasks: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                external_id: { type: 'string', description: 'ClickUp task id' },
                list_external_id: { type: 'string' },
                parent_external_id: { type: 'string' },
                title: { type: 'string' },
                description: { type: 'string' },
                status,
                priority: { type: 'string', enum: ['urgent', 'high', 'normal', 'low', 'none'] },
                item_type: { type: 'string', enum: ['task', 'milestone', 'bug', 'feature', 'idea'] },
                due_at: { type: 'string', description: 'RFC 3339. Without it the task has no due date.' },
                start_at: { type: 'string', description: 'RFC 3339' },
                created_at: { type: 'string', description: 'RFC 3339, original creation date' },
                completed_at: { type: 'string', description: 'RFC 3339' },
                archived: { type: 'boolean' },
                assignee_emails: { type: 'array', items: { type: 'string' } },
                creator_email: { type: 'string' },
                tags: { type: 'array', items: { type: 'string' } },
                story_points: { type: 'number' },
                estimate_minutes: { type: 'number' },
                custom_fields: { type: 'object' },
                checklists: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      external_id: { type: 'string' },
                      name: { type: 'string' },
                      items: {
                        type: 'array',
                        items: {
                          type: 'object',
                          properties: { name: { type: 'string' }, resolved: { type: 'boolean' } },
                          required: ['name'],
                        },
                      },
                    },
                    required: ['external_id'],
                  },
                },
                comments: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      external_id: { type: 'string' },
                      author_email: { type: 'string' },
                      author_name: { type: 'string' },
                      body: { type: 'string' },
                      created_at: { type: 'string', description: 'RFC 3339' },
                    },
                    required: ['external_id', 'body'],
                  },
                },
                time_entries: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      external_id: { type: 'string' },
                      user_email: { type: 'string' },
                      started_at: { type: 'string', description: 'RFC 3339' },
                      duration_seconds: { type: 'number' },
                      billable: { type: 'boolean' },
                      note: { type: 'string' },
                    },
                    required: ['external_id', 'started_at', 'duration_seconds'],
                  },
                },
              },
              required: ['external_id', 'list_external_id', 'title'],
            },
          },
        },
        required: ['tasks'],
      },
    },
    {
      name: 'import_docs',
      description:
        'Migration from ClickUp, docs. Run import_structure first so space_external_id and folder_external_id resolve. Creates or updates up to 50 docs per call, keeping original dates and authors (matched by e-mail; unmatched people are returned in unresolved_users). Pages can be sent in any order within a call. Re-running updates instead of duplicating. The page hierarchy (parent_external_id) is kept as metadata only.',
      annotations: hints('write'),
      inputSchema: {
        type: 'object',
        properties: {
          organization_id,
          docs: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                external_id: { type: 'string', description: 'ClickUp doc or page id' },
                title: { type: 'string' },
                content: { type: 'string', description: 'Markdown or HTML' },
                parent_external_id: { type: 'string' },
                space_external_id: { type: 'string' },
                folder_external_id: { type: 'string' },
                author_email: { type: 'string' },
                status: { type: 'string', enum: ['draft', 'published', 'archived'], description: 'Defaults to published' },
                tags: { type: 'array', items: { type: 'string' } },
                created_at: { type: 'string', description: 'RFC 3339' },
                updated_at: { type: 'string', description: 'RFC 3339' },
                position: { type: 'number', description: 'Integer order among siblings' },
              },
              required: ['external_id', 'title'],
            },
          },
        },
        required: ['docs'],
      },
    },
    {
      name: 'import_relationships',
      description:
        'Migration from ClickUp, step 3 (after all import_tasks). Links already imported tasks: dependencies and links. Max 500 per call; linking twice is a no-op.',
      annotations: hints('write'),
      inputSchema: {
        type: 'object',
        properties: {
          organization_id,
          relationships: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                source_external_id: { type: 'string' },
                target_external_id: { type: 'string' },
                type: {
                  type: 'string',
                  enum: ['blocks', 'blocked_by', 'relates_to', 'duplicates', 'duplicated_by'],
                  description: 'Defaults to relates_to',
                },
              },
              required: ['source_external_id', 'target_external_id'],
            },
          },
        },
        required: ['relationships'],
      },
    },
    {
      name: 'import_attachments',
      description:
        'Migration from ClickUp, step 4 (after import_tasks). The server downloads each file from its ClickUp URL (https, ClickUp hosts only) and stores a copy; ClickUp links expire, so run this soon after reading them. Max 10 files per call, 50 MB each. Files already imported are skipped.',
      annotations: hints('write', true),
      inputSchema: {
        type: 'object',
        properties: {
          organization_id,
          attachments: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                task_external_id: { type: 'string' },
                external_id: { type: 'string', description: 'ClickUp attachment id' },
                filename: { type: 'string' },
                content_type: { type: 'string' },
                url: { type: 'string' },
              },
              required: ['task_external_id', 'external_id', 'url'],
            },
          },
        },
        required: ['attachments'],
      },
    },
  ];
}
