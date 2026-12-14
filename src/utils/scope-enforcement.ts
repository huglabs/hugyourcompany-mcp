/**
 * Scope Enforcement Utility
 *
 * Provides tool-level scope checking for MCP server operations.
 * Each tool requires specific scopes to be present in the user's token.
 */

/**
 * Map of tool names to their required scopes.
 * A tool is authorized if the user has at least one of the listed scopes.
 */
export const TOOL_SCOPE_REQUIREMENTS: Record<string, string[]> = {
  // Same vocabulary the API keys are issued with (see AvailableScopes in the Go backend).
  search_docs: ['search:execute', 'docs:read'],
  get_document: ['docs:read'],
  list_documents: ['docs:read'],
  list_collections: ['collections:read', 'docs:read'],
  get_collection: ['collections:read', 'docs:read'],
  knowledge_query: ['search:execute', 'ai:chat'],
  create_document: ['docs:write'],
  update_document: ['docs:write'],
  import_docs: ['tasks:import'],
  import_structure: ['tasks:import'],
  import_tasks: ['tasks:import'],
  import_relationships: ['tasks:import'],
  import_attachments: ['tasks:import'],
  list_organizations: ['orgs:read'],
  list_org_members: ['orgs:read'],
  whoami: [],
  list_spaces: ['tasks:read'],
  list_lists: ['tasks:read'],
  list_tasks: ['tasks:read'],
  get_task: ['tasks:read'],
  get_epic_rollup: ['tasks:read'],
  list_sprints: ['tasks:read'],
  list_time_entries: ['tasks:read'],
  create_task: ['tasks:write'],
  create_sprint: ['tasks:write'],
  create_space: ['tasks:write'],
  create_list: ['tasks:write'],
  update_task: ['tasks:write'],
  delete_task: ['tasks:delete'],
  create_task_comment: ['tasks:write'],
  log_time: ['tasks:write'],
  create_document_comment: ['docs:write'],
  list_document_comments: ['docs:read'],
  update_time_entry: ['tasks:write'],
  delete_time_entry: ['tasks:delete'],
  list_sessions: ['ai:generate'],
  create_session: ['ai:generate'],
  generate_in_session: ['ai:generate'],
  archive_session: ['ai:generate'],
  list_org_invites: ['org:invite'],
  create_org_invite: ['org:invite'],
  cancel_org_invite: ['org:invite'],
  list_portal_releases: ['portal:publish'],
  publish_portal_release: ['portal:publish'],
  list_composio_connections: ['composio:execute'],
  execute_composio_tool: ['composio:execute'],
  delete_document: ['docs:delete'],
  list_webhooks: ['webhooks:manage'],
  create_webhook: ['webhooks:manage'],
  delete_webhook: ['webhooks:manage'],
  list_conversations: ['ai:chat'],
  get_conversation: ['ai:chat'],
  get_session: ['ai:generate'],
  get_webhook: ['webhooks:manage'],
  list_webhook_deliveries: ['webhooks:manage'],
  rag_status: ['ai:chat'],
  chat: ['ai:chat'],
  list_personas: ['ai:chat', 'docs:read'],
  get_persona: ['ai:chat', 'docs:read'],
  delete_conversation: ['ai:chat'],
  rate_generation: ['ai:generate'],
  update_webhook: ['webhooks:manage'],
  test_webhook: ['webhooks:manage'],
  rag_index: ['ai:chat', 'docs:read'],
  agent_me: ['runs:read'],
  load_skill: ['runs:read'],
  list_memories: ['runs:read'],
  memory: ['tasks:write'],
  inbox_lite: ['inbox:read'],
  run_context: ['runs:read'],
  list_runs: ['runs:read', 'ai:generate'],
  get_run: ['runs:read', 'ai:generate'],
  cancel_run: ['runs:write', 'ai:generate'],
  retry_run: ['runs:write', 'ai:generate'],
  list_routines: ['routines:read'],
  trigger_routine: ['routines:write'],
  decide_approval: ['inbox:write'],
  answer_question: ['inbox:write'],
  ask_user: ['tasks:write'],
  request_confirmation: ['tasks:write'],
};

/**
 * Tools that need EVERY listed scope, not just one. A tool here keeps its
 * TOOL_SCOPE_REQUIREMENTS entry (shown in docs) but is only authorized and
 * listed when all of these are covered.
 */
export const ALL_OF: Record<string, string[]> = { rag_index: ['ai:chat', 'docs:read'] };

/** Tools any authenticated key may use, whatever its scopes. */
export const AUTHENTICATED_ONLY: readonly string[] = ['whoami'];

/** A granted scope covers a required one when equal, "*", or a "group:*" prefix wildcard. */
function covers(granted: string, required: string): boolean {
  if (granted === '*' || granted === required) return true;
  return granted.endsWith(':*') && required.startsWith(granted.slice(0, -1));
}

/**
 * Result of a scope check operation
 */
export interface ScopeCheckResult {
  /** Whether the user has the required scope */
  authorized: boolean;
  /** The required scopes for the tool (empty if tool not found) */
  requiredScopes: string[];
  /** The user's scopes that were checked */
  userScopes: string[];
  /** True when the name is not in the registry at all (as opposed to a missing scope) */
  unknownTool: boolean;
  /** Error message if not authorized */
  errorMessage?: string;
}

/**
 * Check if a user has the required scope to execute a tool.
 *
 * @param toolName - The name of the tool being called
 * @param userScopes - Array of scopes the user has (from their token)
 * @returns ScopeCheckResult with authorization status and details
 *
 * @example
 * const result = checkToolScope('search_docs', ['docs:read', 'chat:read']);
 * if (!result.authorized) {
 *   throw new Error(result.errorMessage);
 * }
 */
export function checkToolScope(toolName: string, userScopes: string[]): ScopeCheckResult {
  if (AUTHENTICATED_ONLY.includes(toolName)) {
    return { authorized: true, requiredScopes: [], userScopes, unknownTool: false };
  }

  const requiredScopes = TOOL_SCOPE_REQUIREMENTS[toolName];

  // If tool is not in the map, deny by default for security
  if (!requiredScopes) {
    return {
      authorized: false,
      requiredScopes: [],
      userScopes,
      unknownTool: true,
      errorMessage: `Unknown tool: ${toolName}. Access denied.`,
    };
  }

  const isCovered = (scope: string) => userScopes.some((granted) => covers(granted, scope));
  const allOf = ALL_OF[toolName];
  const hasRequiredScope = allOf ? allOf.every(isCovered) : requiredScopes.some(isCovered);

  if (hasRequiredScope) {
    return {
      authorized: true,
      requiredScopes,
      userScopes,
      unknownTool: false,
    };
  }

  return {
    authorized: false,
    requiredScopes,
    userScopes,
    unknownTool: false,
    errorMessage: `Insufficient scope for tool '${toolName}'. Required: ${allOf ? 'all' : 'one'} of [${requiredScopes.join(', ')}]. User has: [${userScopes.join(', ') || 'none'}]`,
  };
}

/** The tools a session with these scopes may call: what tools/list shows. */
export function toolsForScopes<T extends { name: string }>(tools: T[], scopes: string[]): T[] {
  return tools.filter((tool) => checkToolScope(tool.name, scopes).authorized);
}

export interface RegistryGaps {
  /** Registered tools with no scope entry */
  unmapped: string[];
  /** Scope entries naming no registered tool */
  staleScopes: string[];
  /** Work/action routes naming no registered tool */
  orphanRoutes: string[];
}

/** Drift report between registered tools, the scope map and the route tables. Empty arrays mean consistent. */
export function registryGaps(
  tools: Array<{ name: string }>,
  routes: { workRoutes: Record<string, unknown>; actionRoutes: Record<string, unknown> }
): RegistryGaps {
  const registered = new Set(tools.map((t) => t.name));
  const mapped = (name: string) => name in TOOL_SCOPE_REQUIREMENTS || AUTHENTICATED_ONLY.includes(name);
  return {
    unmapped: [...registered].filter((n) => !mapped(n)).sort(),
    staleScopes: Object.keys(TOOL_SCOPE_REQUIREMENTS).filter((n) => !registered.has(n)).sort(),
    orphanRoutes: [...Object.keys(routes.workRoutes), ...Object.keys(routes.actionRoutes)]
      .filter((n) => !registered.has(n))
      .sort(),
  };
}

/**
 * JSON-RPC error codes for scope-related errors
 */
export const SCOPE_ERROR_CODES = {
  /** User lacks required scope for the operation */
  INSUFFICIENT_SCOPE: -32001,
  /** Tool name is not recognized */
  UNKNOWN_TOOL: -32002,
} as const;

/**
 * Create a JSON-RPC error response for scope failures
 *
 * @param requestId - The JSON-RPC request ID
 * @param checkResult - The result from checkToolScope
 * @returns A properly formatted JSON-RPC error response
 */
export function createScopeErrorResponse(
  requestId: string | number | undefined,
  checkResult: ScopeCheckResult
): {
  jsonrpc: '2.0';
  id: string | number | undefined;
  error: { code: number; message: string; data?: unknown };
} {
  const code = checkResult.unknownTool
    ? SCOPE_ERROR_CODES.UNKNOWN_TOOL
    : SCOPE_ERROR_CODES.INSUFFICIENT_SCOPE;

  return {
    jsonrpc: '2.0',
    id: requestId,
    error: {
      code,
      message: checkResult.errorMessage || 'Access denied',
      data: {
        requiredScopes: checkResult.requiredScopes,
        userScopes: checkResult.userScopes,
      },
    },
  };
}
