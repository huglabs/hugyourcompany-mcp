/**
 * Team Context Utility
 * Handles team isolation for MCP operations
 *
 * This module provides:
 * - Token validation against the internal auth endpoint
 * - Team context extraction for tenant isolation
 * - Session context building for MCP operations
 */

/**
 * Full context for an MCP session
 */
export interface MCPContext {
  /** Unique session identifier */
  sessionId: string;
  /** User identifier from auth validation */
  userId: string;
  /** Team identifier for tenant isolation */
  teamId: number;
  /** Organization identifier, used for isolation when there is no team (teamId 0) */
  organizationId: number;
  /** Authorized scopes for this session */
  scopes: string[];
}

/**
 * Result of token validation against the backend
 */
export interface TokenValidationResult {
  /** Whether the token is valid */
  valid: boolean;
  /** User ID if validation succeeded */
  userId?: string;
  /** Team ID for tenant isolation */
  teamId?: number;
  /** Organization ID for tenant isolation */
  organizationId?: number;
  /** Authorized scopes */
  scopes?: string[];
  /** Error message if validation failed */
  error?: string;
  /** True when the failure is the MCP's own backend credential, not the caller's token */
  serviceError?: boolean;
}

/**
 * Response shape from the internal auth validation endpoint
 * Matches Go's TokenValidationResponse struct in api/v1/handlers/internal.go
 */
interface InternalAuthResponse {
  valid: boolean;
  user_id?: number;  // Go returns int, we convert to string
  team_id?: number;
  organization_id?: number;
  scopes?: string[];
  error?: string;
}

/**
 * Get the internal service key for backend communication
 */
function getInternalServiceKey(): string | undefined {
  return process.env.MCP_INTERNAL_SERVICE_KEY;
}

/**
 * Validate token and extract team context from backend
 *
 * Calls the internal auth validation endpoint which returns
 * full user context including team ID and scopes.
 *
 * @param token - Bearer token to validate
 * @param apiBaseUrl - Base URL of the HugYourDocs API
 * @returns Validation result with user context
 *
 * @example
 * const result = await validateTokenWithContext(token, 'https://hugyc.io/api/v1');
 * if (result.valid) {
 *   console.log(`User ${result.userId} belongs to team ${result.teamId}`);
 * }
 */
export async function validateTokenWithContext(
  token: string,
  apiBaseUrl: string
): Promise<TokenValidationResult> {
  const serviceKey = getInternalServiceKey();

  try {
    // Use internal validation endpoint for full context
    // Go backend expects: X-Internal-Key header and token in request body
    const response = await fetch(`${apiBaseUrl}/internal/auth/validate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // Internal service key for service-to-service auth (Go expects X-Internal-Key)
        ...(serviceKey ? { 'X-Internal-Key': serviceKey } : {}),
      },
      body: JSON.stringify({ token }),
    });

    if (response.ok) {
      const data = await response.json() as InternalAuthResponse;

      // Go returns { valid: bool, user_id: int, team_id: int, scopes: []string, error: string }
      if (!data.valid) {
        return { valid: false, error: data.error || 'Token validation failed' };
      }

      return {
        valid: true,
        // Convert int user_id to string for TypeScript interface
        userId: String(data.user_id),
        teamId: data.team_id,
        organizationId: data.organization_id,
        scopes: data.scopes || [],
      };
    }

    // The internal endpoint only answers 401/403 when X-Internal-Key is missing or wrong;
    // a bad user token comes back 200 with valid:false. So this is our config, not the caller's token.
    if (response.status === 401 || response.status === 403) {
      console.error(
        `Internal auth endpoint rejected the service credential (HTTP ${response.status}). ` +
        'Check that MCP_INTERNAL_SERVICE_KEY matches the backend INTERNAL_SERVICE_KEY.'
      );
      return { valid: false, serviceError: true, error: 'Authentication service unavailable' };
    }

    // Try to extract error message from response
    try {
      const errorData = await response.json() as { error?: string; message?: string };
      const errorMessage = errorData.error || errorData.message || `Token validation failed: ${response.status}`;
      return { valid: false, error: errorMessage };
    } catch {
      return { valid: false, error: `Token validation failed: ${response.status}` };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return { valid: false, error: `Token validation error: ${message}` };
  }
}

/**
 * Build MCP context from validation result
 *
 * Creates a full MCPContext object from a successful validation,
 * suitable for use throughout the MCP message handling flow.
 *
 * @param sessionId - The SSE session ID
 * @param validation - Result from validateTokenWithContext
 * @returns MCPContext if validation was successful, null otherwise
 *
 * @example
 * const validation = await validateTokenWithContext(token, apiBaseUrl);
 * const context = buildMCPContext(sessionId, validation);
 * if (context) {
 *   await handleMCPMessage(message, context);
 * }
 */
export function buildMCPContext(
  sessionId: string,
  validation: TokenValidationResult
): MCPContext | null {
  if (!validation.valid || !validation.userId) {
    return null;
  }

  const teamId = validation.teamId ?? 0;
  const organizationId = validation.organizationId ?? 0;

  return {
    sessionId,
    userId: validation.userId,
    teamId,
    organizationId,
    scopes: validation.scopes || [],
  };
}

/**
 * Type guard to check if a context is valid
 */
export function isValidContext(context: MCPContext | null): context is MCPContext {
  return context !== null && context.teamId !== undefined && context.userId !== undefined;
}

/**
 * Extract team ID from context for API calls
 * Returns undefined if teamId is 0 (no team isolation)
 */
export function getTeamIdForApi(context: MCPContext): number | undefined {
  return context.teamId !== 0 ? context.teamId : undefined;
}
