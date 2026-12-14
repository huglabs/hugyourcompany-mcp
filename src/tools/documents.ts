import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { hints } from '../types.js';

export function registerDocumentTools(): Tool[] {
  return [
    {
      name: 'get_document',
      annotations: hints('read'),
      description:
        'Get the full content of a specific document by its ID. Use this after finding a document via search to get the complete content.',
      inputSchema: {
        type: 'object',
        properties: {
          id: {
            type: 'string',
            description: 'The document ID',
          },
        },
        required: ['id'],
      },
    },
    {
      name: 'update_document',
      annotations: hints('destructive'),
      description:
        'Update an existing document by ID. Only the fields you send change. Editing the title or content of a published document creates a change request for an approver instead of applying directly.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'The document ID' },
          title: { type: 'string' },
          content: { type: 'string' },
          status: { type: 'string', enum: ['draft', 'published', 'archived'] },
          doc_type: { type: 'string', enum: ['guide', 'tutorial', 'reference', 'faq', 'api', 'changelog'] },
          tags: { type: 'array', items: { type: 'string' }, description: 'Max 10 tags' },
        },
        required: ['id'],
      },
    },
    {
      name: 'list_documents',
      annotations: hints('read'),
      description:
        'List documents in HugYourDocs. Optionally filter by collection. Returns paginated results with document metadata.',
      inputSchema: {
        type: 'object',
        properties: {
          collection_id: {
            type: 'number',
            minimum: 0,
            description: 'Optional: Filter to documents in a specific collection',
          },
          page: {
            type: 'number',
            description: 'Page number for pagination (default: 1)',
          },
          per_page: {
            type: 'number',
            description: 'Number of documents per page (default: 20, max: 100)',
          },
        },
        required: [],
      },
    },
    {
      name: 'list_collections',
      annotations: hints('read'),
      description:
        'List all available document collections. Collections organize documents by topic, project, or team.',
      inputSchema: {
        type: 'object',
        properties: {},
        required: [],
      },
    },
  ];
}
