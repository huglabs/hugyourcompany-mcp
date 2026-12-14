import type { Resource } from '@modelcontextprotocol/sdk/types.js';

export function registerDocumentResources(): Resource[] {
  // Note: In a full implementation, this would dynamically list
  // available documents as resources. For now, we define the
  // resource template pattern.
  return [
    {
      uri: 'hugyourcompany://documents',
      name: 'HugYourCompany Documents',
      description:
        'Access documents from HugYourCompany. Use the pattern hugyourcompany://documents/{id} to read specific documents.',
      mimeType: 'text/markdown',
    },
  ];
}

// Resource URI patterns:
// - hugyourcompany://documents/{id} - Get a specific document by ID
// - hugyourcompany://collections/{id} - Get collection metadata
// - hugyourcompany://search?q={query} - Search results as a resource
