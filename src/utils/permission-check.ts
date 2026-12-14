/**
 * Permission Check Utility
 * Validates user access to collections/documents before operations
 */

export interface PermissionCheckRequest {
  userId: string | number;  // Accepts string (from MCPContext) or number - will be converted to int for Go
  teamId: number;
  /** Used instead of teamId when the caller has no team (teamId 0) */
  organizationId?: number;
  collectionId?: number;
  documentId?: string;
  requiredLevel: 'view' | 'edit' | 'manage';
}

export interface PermissionCheckResult {
  allowed: boolean;
  level: string;  // 'none', 'view', 'edit', 'manage'
  source: string; // 'owner', 'team_owner', 'team_admin', 'explicit', 'platform', 'inherited', 'none'
}

/**
 * Check permission via internal API
 * Calls the backend permission check endpoint
 */
export async function checkPermission(
  req: PermissionCheckRequest,
  apiBaseUrl: string
): Promise<PermissionCheckResult> {
  const internalServiceKey = process.env.MCP_INTERNAL_SERVICE_KEY;

  if (!internalServiceKey) {
    // In production, permission checks are REQUIRED - fail securely
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'MCP_INTERNAL_SERVICE_KEY is required in production for permission checks'
      );
    }
    // In development/STDIO mode, allow bypass with warning
    console.warn(
      'WARNING: MCP_INTERNAL_SERVICE_KEY not configured - permission checks disabled (dev mode only). ' +
      'All operations will be allowed. Configure this key for production deployments.'
    );
    return {
      allowed: true,
      level: 'manage',
      source: 'bypass',  // Explicit source indicating permission bypass
    };
  }

  try {
    const endpoint = `${apiBaseUrl}/internal/permissions/check`;

    // Convert userId to number for Go backend (expects int)
    const userIdNum = typeof req.userId === 'string' ? parseInt(req.userId, 10) : req.userId;

    const body: Record<string, unknown> = {
      user_id: userIdNum,
      required_level: req.requiredLevel,
    };

    if (req.teamId > 0) {
      body.team_id = req.teamId;
    } else {
      body.organization_id = req.organizationId;
    }

    if (req.collectionId !== undefined) {
      body.collection_id = req.collectionId;
    }

    if (req.documentId !== undefined) {
      body.document_id = req.documentId;
    }

    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Key': internalServiceKey,  // Go expects X-Internal-Key
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      // On API error, deny by default for security
      console.error(`Permission check API error: ${response.status} ${response.statusText}`);
      return {
        allowed: false,
        level: 'none',
        source: 'none',
      };
    }

    const result = await response.json() as PermissionCheckResult;
    return result;
  } catch (error) {
    // On network/parsing error, deny by default for security
    console.error('Permission check failed:', error instanceof Error ? error.message : 'Unknown error');
    return {
      allowed: false,
      level: 'none',
      source: 'none',
    };
  }
}

/**
 * Shortcut: check if user can view a document
 */
export async function canViewDocument(
  userId: string,
  teamId: number,
  organizationId: number,
  documentId: string,
  apiBaseUrl: string
): Promise<boolean> {
  const result = await checkPermission(
    {
      userId,
      teamId,
      organizationId,
      documentId,
      requiredLevel: 'view',
    },
    apiBaseUrl
  );
  return result.allowed;
}

/**
 * Shortcut: check if user can edit in a collection
 */
export async function canEditCollection(
  userId: string,
  teamId: number,
  organizationId: number,
  collectionId: number,
  apiBaseUrl: string
): Promise<boolean> {
  const result = await checkPermission(
    {
      userId,
      teamId,
      organizationId,
      collectionId,
      requiredLevel: 'edit',
    },
    apiBaseUrl
  );
  return result.allowed;
}
