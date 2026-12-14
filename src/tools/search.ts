import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { hints } from '../types.js';

export function registerSearchTools(): Tool[] {
  return [
    {
      name: 'search_docs',
      annotations: hints('read'),
      description:
        'Search through HugYourDocs documentation. Returns relevant documents matching the query with snippets and relevance scores.',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'The search query to find relevant documentation',
          },
          collection_id: {
            type: 'number',
            minimum: 0,
            description: 'Optional: Filter results to a specific collection',
          },
          doc_type: {
            type: 'string',
            description:
              'Optional: Filter by document type (e.g., "guide", "api", "tutorial")',
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional: Filter by tags',
          },
          limit: {
            type: 'number',
            description: 'Maximum number of results to return (default: 10)',
          },
        },
        required: ['query'],
      },
    },
  ];
}
