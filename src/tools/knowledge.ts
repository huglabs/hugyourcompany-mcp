import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { hints } from '../types.js';

export function registerKnowledgeTools(): Tool[] {
  return [
    {
      name: 'knowledge_query',
      annotations: hints('read', true),
      description:
        'RAG-powered knowledge retrieval. Returns relevant document chunks with sources. Optionally generates an AI answer. Use this when you want raw context to do your own reasoning, or when you need source citations.',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'The question or query to search the knowledge base',
          },
          top_k: {
            type: 'number',
            description: 'Number of source chunks to retrieve (default: 5, max: 20)',
          },
          generate_answer: {
            type: 'boolean',
            description: 'If true, generates an AI answer from the sources. If false, returns only the raw sources for your own reasoning.',
          },
        },
        required: ['query'],
      },
    },
    {
      name: 'list_personas',
      annotations: hints('read'),
      description:
        'List available AI agents (personas). Each agent has a different personality, tone, and expertise area (e.g., support bot, sales assistant, technical writer).',
      inputSchema: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: ['marketing', 'sales', 'product', 'engineering', 'support', 'custom'],
            description: 'Filter agents by type',
          },
          limit: {
            type: 'number',
            description: 'Maximum number of agents to return (default: 50, max: 100)',
          },
        },
        required: [],
      },
    },
    {
      name: 'get_persona',
      annotations: hints('read'),
      description:
        'Get detailed information about a specific AI agent (persona), including its configuration, tone, target audience, and expertise areas.',
      inputSchema: {
        type: 'object',
        properties: {
          id: {
            type: 'number',
            minimum: 1,
            description: 'The ID of the agent/persona to retrieve',
          },
        },
        required: ['id'],
      },
    },
    {
      name: 'create_document',
      annotations: hints('write'),
      description:
        'Create a new document in the knowledge base. Useful for tech teams that want to programmatically add documentation, guides, or API references. ' +
        "With an agent's key, the document is a draft of the person you act for, only title and content are used, and it may return {status: \"pending_approval\", approval_id}. " +
        'Put only the document itself in content, without remarks such as "here is the document", then share its url with the person.',
      inputSchema: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: 'Document title (1-255 characters)',
          },
          content: {
            type: 'string',
            description: 'Document content in markdown format (max 1MB)',
          },
          doc_type: {
            type: 'string',
            enum: ['guide', 'tutorial', 'reference', 'faq', 'api', 'changelog'],
            description: 'Type of document (default: guide)',
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: 'Tags for categorization (max 10 tags, 50 chars each)',
          },
          collection_id: {
            type: 'number',
            minimum: 0,
            description: 'Target collection ID the document is created in (optional)',
          },
        },
        required: ['title', 'content'],
      },
    },
  ];
}
