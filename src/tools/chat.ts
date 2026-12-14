import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { hints } from '../types.js';

export function registerChatTools(): Tool[] {
  return [
    {
      name: 'chat',
      annotations: hints('write', true),
      description:
        'Chat with the HugYourDocs AI assistant. Ask questions about your documentation and get AI-powered answers with source citations.',
      inputSchema: {
        type: 'object',
        properties: {
          message: {
            type: 'string',
            description: 'Your question or message to the documentation assistant',
          },
          conversation_id: {
            type: 'string',
            description:
              'Optional: Continue a previous conversation by providing its ID',
          },
          collection_id: {
            type: 'number',
            minimum: 0,
            description: 'Optional: Limit the assistant to a specific collection',
          },
          include_sources: {
            type: 'boolean',
            description:
              'Optional: Include source document references in the response (default: true)',
          },
        },
        required: ['message'],
      },
    },
  ];
}
