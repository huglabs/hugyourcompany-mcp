/**
 * Audit Logger for MCP Server Operations
 *
 * Provides structured JSON logging for all MCP tool calls and resource accesses.
 * Optionally sends audit events to a backend endpoint (fire-and-forget pattern).
 */

export interface AuditEvent {
  timestamp: string;
  sessionId: string;
  userId?: string;
  teamId?: string;
  tool: string;
  resourceId?: string;
  resourceType?: string;
  action: 'read' | 'write' | 'search' | 'chat' | 'list' | 'create' | 'query';
  success: boolean;
  errorCode?: string;
  durationMs: number;
  metadata?: Record<string, unknown>;
}

export interface AuditLoggerConfig {
  /** Optional backend endpoint to POST audit events */
  auditEndpoint?: string;
  /** API key for backend authentication */
  apiKey?: string;
  /** Whether to log to stderr (default: true) */
  logToStderr?: boolean;
  /** Whether to enable async POST to backend (default: false) */
  enableBackendPost?: boolean;
}

// Global configuration
let config: AuditLoggerConfig = {
  logToStderr: true,
  enableBackendPost: false,
};

/**
 * Configure the audit logger
 */
export function configureAuditLogger(newConfig: AuditLoggerConfig): void {
  config = { ...config, ...newConfig };
}

/**
 * Format and log an audit event
 */
export function auditLog(event: AuditEvent): void {
  const logEntry = {
    type: 'mcp_audit',
    ...event,
  };

  // Log to stderr as structured JSON
  if (config.logToStderr !== false) {
    console.error(JSON.stringify(logEntry));
  }

  // Fire-and-forget POST to backend (if configured)
  if (config.enableBackendPost && config.auditEndpoint) {
    postAuditEventAsync(logEntry).catch(() => {
      // Silently ignore errors - fire and forget
    });
  }
}

/**
 * Async POST to backend audit endpoint (fire-and-forget)
 */
async function postAuditEventAsync(event: Record<string, unknown>): Promise<void> {
  if (!config.auditEndpoint) return;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };

  if (config.apiKey) {
    headers['Authorization'] = `Bearer ${config.apiKey}`;
  }

  await fetch(config.auditEndpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(event),
  });
}

/**
 * Helper to determine action type from tool name
 */
export function getActionFromTool(toolName: string): AuditEvent['action'] {
  if (toolName.startsWith('search_') || toolName === 'search_docs') return 'search';
  if (toolName.startsWith('list_')) return 'list';
  if (toolName.startsWith('get_')) return 'read';
  if (toolName.startsWith('create_')) return 'create';
  if (toolName === 'chat') return 'chat';
  if (toolName === 'knowledge_query') return 'query';
  return 'read';
}

/**
 * Helper to extract resource ID from tool arguments
 */
export function extractResourceId(toolName: string, args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;

  // Direct ID parameters
  if (args.id !== undefined) return String(args.id);

  // Collection ID for list/search operations
  if (args.collection_id !== undefined) return `collection:${args.collection_id}`;

  // Conversation ID for chat
  if (args.conversation_id !== undefined) return `conversation:${args.conversation_id}`;

  return undefined;
}

/**
 * Helper to determine resource type from tool name
 */
export function getResourceType(toolName: string): string | undefined {
  if (toolName.includes('document')) return 'document';
  if (toolName.includes('collection')) return 'collection';
  if (toolName.includes('persona')) return 'persona';
  if (toolName === 'chat') return 'chat';
  if (toolName === 'knowledge_query') return 'knowledge';
  if (toolName === 'search_docs') return 'search';
  return undefined;
}

/**
 * Create a timing helper for measuring operation duration
 */
export function createTimer(): { elapsed: () => number } {
  const start = Date.now();
  return {
    elapsed: () => Date.now() - start,
  };
}

/**
 * High-level helper to log a tool call with timing
 */
export function logToolCall(
  sessionId: string,
  toolName: string,
  args: Record<string, unknown> | undefined,
  success: boolean,
  durationMs: number,
  options?: {
    userId?: string;
    teamId?: string;
    errorCode?: string;
    metadata?: Record<string, unknown>;
  }
): void {
  auditLog({
    timestamp: new Date().toISOString(),
    sessionId,
    userId: options?.userId,
    teamId: options?.teamId,
    tool: toolName,
    resourceId: extractResourceId(toolName, args),
    resourceType: getResourceType(toolName),
    action: getActionFromTool(toolName),
    success,
    errorCode: options?.errorCode,
    durationMs,
    metadata: options?.metadata,
  });
}

/**
 * High-level helper to log a resource read with timing
 */
export function logResourceRead(
  sessionId: string,
  uri: string,
  success: boolean,
  durationMs: number,
  options?: {
    userId?: string;
    teamId?: string;
    errorCode?: string;
  }
): void {
  // Extract resource ID from URI
  const match = uri.match(/^hugyourcompany:\/\/([^/]+)\/(.+)$/);
  const resourceType = match?.[1];
  const resourceId = match?.[2];

  auditLog({
    timestamp: new Date().toISOString(),
    sessionId,
    userId: options?.userId,
    teamId: options?.teamId,
    tool: 'resource_read',
    resourceId,
    resourceType,
    action: 'read',
    success,
    errorCode: options?.errorCode,
    durationMs,
  });
}
