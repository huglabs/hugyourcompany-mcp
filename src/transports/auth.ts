/**
 * Bearer authentication, dev keys and CORS shared by the Streamable HTTP and
 * the deprecated HTTP+SSE transports.
 */

import { Request, Response, NextFunction } from 'express';
import {
  TokenValidationResult,
  validateTokenWithContext,
} from '../utils/team-context.js';

// ============================================================================
// SECURITY CONFIGURATION
// ============================================================================

/**
 * Production safety check - prevents dangerous dev settings in production
 */
export function validateSecurityConfiguration(): void {
  const isProduction = process.env.NODE_ENV === 'production';
  const skipAuthEnabled = process.env.SKIP_AUTH === 'true';

  if (isProduction && skipAuthEnabled) {
    console.error('FATAL SECURITY ERROR: SKIP_AUTH=true is not allowed in production environment.');
    console.error('Remove SKIP_AUTH or set NODE_ENV to development.');
    process.exit(1);
  }
}

export const MAX_JSON_BODY = '1mb';

// Run security validation on module load
validateSecurityConfiguration();

/**
 * Development API keys whitelist
 * Format: Comma-separated list of keys in MCP_DEV_API_KEYS env var
 * Example: MCP_DEV_API_KEYS=dev-key-1,dev-key-2,test-key-local
 */
function getDevApiKeys(): Set<string> {
  const devKeysEnv = process.env.MCP_DEV_API_KEYS || '';
  if (!devKeysEnv) {
    return new Set();
  }
  return new Set(devKeysEnv.split(',').map(k => k.trim()).filter(k => k.length > 0));
}

/**
 * Check if a token is a valid development key
 */
function isValidDevKey(token: string): boolean {
  const devKeys = getDevApiKeys();
  return devKeys.has(token);
}

/**
 * Parse CORS origins from environment variable
 * Format: Comma-separated list in MCP_CORS_ORIGINS env var
 * Example: MCP_CORS_ORIGINS=https://app.hugyourcompany.com,https://admin.hugyourcompany.com
 */
export function parseCorsOrigins(): string[] {
  const corsEnv = process.env.MCP_CORS_ORIGINS || '';

  // If no origins specified, use secure defaults based on environment
  if (!corsEnv) {
    const isProduction = process.env.NODE_ENV === 'production';
    if (isProduction) {
      // In production, default to no CORS (same-origin only)
      // Admin must explicitly configure allowed origins
      console.warn('WARNING: No MCP_CORS_ORIGINS configured. CORS will reject cross-origin requests.');
      return [];
    }
    // In development, allow localhost origins
    return [
      'http://localhost:3000',
      'http://localhost:3001',
      'http://localhost:5173',
      'http://127.0.0.1:3000',
      'http://127.0.0.1:3001',
      'http://127.0.0.1:5173',
    ];
  }

  // Parse comma-separated origins
  const origins = corsEnv.split(',').map(o => o.trim()).filter(o => o.length > 0);

  // Warn if wildcard is used in production
  if (process.env.NODE_ENV === 'production' && origins.includes('*')) {
    console.warn('SECURITY WARNING: Using wildcard (*) CORS origin in production is not recommended.');
  }

  return origins;
}


type Owner = { userId?: string; teamId?: number };

export const sessionBelongsTo = (session: Owner, caller: Owner): boolean =>
  !!session.userId &&
  session.userId === caller.userId &&
  session.teamId !== undefined &&
  session.teamId === caller.teamId;

/**
 * Context for a development key. A context with neither team nor organization is refused by the
 * tool handler, so when MCP_DEV_USER_TOKEN (a real API key or JWT of the dev user) is set, the
 * context is that user's, with the team and the default organization the internal endpoint
 * resolves for them. Without it the key carries no tenant and tools will refuse it.
 */
async function devContext(
  devUserId: string,
  apiBaseUrl: string
): Promise<TokenValidationResult> {
  const realToken = process.env.MCP_DEV_USER_TOKEN;
  if (realToken) {
    const real = await validateTokenWithContext(realToken, apiBaseUrl);
    if (real.valid) {
      return { ...real, scopes: ['*'] };
    }
    console.warn(`WARNING: MCP_DEV_USER_TOKEN did not validate: ${real.error}`);
  } else {
    console.warn('WARNING: dev key has no organization. Set MCP_DEV_USER_TOKEN to a real user token.');
  }
  return {
    valid: true,
    userId: devUserId,
    teamId: 0,
    scopes: ['*'],
  };
}

/**
 * Validates Bearer token against HugYourDocs API
 *
 * Authentication flow:
 * 1. In development mode with allowlisted dev keys: validate against MCP_DEV_API_KEYS
 * 2. Otherwise: validate against the HugYourDocs internal API
 *
 * Security notes:
 * - SKIP_AUTH=true is blocked in production (validated on startup)
 * - Dev keys only work in non-production environments
 * - All production auth goes through the internal API endpoint
 *
 * Returns full context including userId, teamId, and scopes for tenant isolation.
 */
export async function validateToken(
  token: string,
  apiBaseUrl: string
): Promise<TokenValidationResult> {
  const isDevelopment = process.env.NODE_ENV !== 'production';

  // Development mode: check for allowlisted dev keys first
  if (isDevelopment) {
    // Check if token is in the allowlisted dev keys
    if (isValidDevKey(token)) {
      console.log('INFO: Authenticated with allowlisted development key');
      // Extract a user identifier from the dev key (e.g., "dev-key-alice" -> "dev-alice")
      const devUserId = `dev-${token.replace(/^dev-key-/, '').substring(0, 20)}`;
      return devContext(devUserId, apiBaseUrl);
    }

    // Fallback: if no dev keys are configured and SKIP_AUTH is enabled (dev only)
    if (process.env.SKIP_AUTH === 'true') {
      const devKeys = getDevApiKeys();
      if (devKeys.size === 0) {
        console.warn('WARNING: SKIP_AUTH enabled without MCP_DEV_API_KEYS. Consider adding dev keys for better security.');
        console.warn('         Example: MCP_DEV_API_KEYS=dev-key-1,dev-key-2');
        return devContext('dev-user-anonymous', apiBaseUrl);
      } else {
        // Dev keys are configured but this token isn't in the list
        return {
          valid: false,
          error: 'Invalid development key. Token not in MCP_DEV_API_KEYS allowlist.',
        };
      }
    }
  }

  // Production mode or no dev bypass: validate against internal API for full context
  return validateTokenWithContext(token, apiBaseUrl);
}

/**
 * Extract Bearer token from Authorization header
 */
export function extractToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  return authHeader.slice(7);
}

/**
 * CORS middleware with strict origin validation
 *
 * Security behavior:
 * - If origins list is empty: reject all cross-origin requests (same-origin only)
 * - If origins contains '*': allow all origins (not recommended for production)
 * - Otherwise: only allow requests from explicitly listed origins
 */
export interface CorsMiddlewareOptions {
  /** Value for Access-Control-Allow-Methods. Defaults to 'GET, POST, OPTIONS'. */
  methods?: string;
  /** Value for Access-Control-Allow-Headers. Defaults to 'Content-Type, Authorization, X-Session-ID'. */
  allowedHeaders?: string;
  /** Value for Access-Control-Expose-Headers. Omitted when unset. */
  exposedHeaders?: string;
}

export function corsMiddleware(
  origins: string[] | undefined,
  options: CorsMiddlewareOptions = {}
) {
  const originList = origins || [];
  const allowMethods = options.methods ?? 'GET, POST, OPTIONS';
  const allowHeaders = options.allowedHeaders ?? 'Content-Type, Authorization, X-Session-ID';
  const exposeHeaders = options.exposedHeaders;

  return (req: Request, res: Response, next: NextFunction) => {
    const requestOrigin = req.headers.origin;

    // Handle preflight and cross-origin requests
    if (requestOrigin) {
      // Check if this origin is allowed
      const isAllowed =
        originList.includes('*') ||
        originList.includes(requestOrigin);

      if (isAllowed) {
        // Set the specific origin, not wildcard (required for credentials)
        res.setHeader('Access-Control-Allow-Origin', requestOrigin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
      } else {
        // Origin not in allowlist - log and reject for cross-origin requests
        if (process.env.NODE_ENV !== 'production') {
          console.warn(`CORS: Blocked request from origin "${requestOrigin}". Allowed origins: ${originList.length > 0 ? originList.join(', ') : '(none - same-origin only)'}`);
        }
        // For preflight requests, we still need to respond (but without CORS headers)
        // The browser will then block the actual request
      }
    }

    // Always set these headers for all requests
    res.setHeader('Access-Control-Allow-Methods', allowMethods);
    res.setHeader('Access-Control-Allow-Headers', allowHeaders);
    if (exposeHeaders) {
      res.setHeader('Access-Control-Expose-Headers', exposeHeaders);
    }
    res.setHeader('Access-Control-Max-Age', '86400'); // Cache preflight for 24 hours

    // Handle preflight requests
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }

    next();
  };
}

/**
 * Extended request interface with auth context
 */
export interface AuthenticatedRequest extends Request {
  userId?: string;
  teamId?: number;
  scopes?: string[];
  tokenValidation?: TokenValidationResult;
  /**
   * The caller's raw bearer token. Backend data calls are made with THIS
   * credential, not the server's own, so that team filtering in the Go API
   * follows the actual user. Never copy it onto MCPContext: that object is
   * destructured into audit records.
   */
  token?: string;
}

/**
 * Authentication middleware
 * Validates token and attaches full context (userId, teamId, scopes) to request
 */
export function authMiddleware(apiBaseUrl: string) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const token = extractToken(req);

    if (!token) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      res.status(401).json({
        error: {
          code: 'unauthorized',
          message: 'Missing Authorization header with Bearer token',
        },
      });
      return;
    }

    const validation = await validateToken(token, apiBaseUrl);

    if (validation.serviceError) {
      res.status(503).json({
        error: {
          code: 'service_unavailable',
          message: 'Authentication service unavailable',
        },
      });
      return;
    }

    if (!validation.valid) {
      res.status(401).json({
        error: {
          code: 'unauthorized',
          message: validation.error || 'Invalid token',
        },
      });
      return;
    }

    // Attach full context to request
    const authReq = req as AuthenticatedRequest;
    authReq.userId = validation.userId;
    authReq.teamId = validation.teamId;
    authReq.scopes = validation.scopes;
    authReq.tokenValidation = validation;
    authReq.token = token;
    next();
  };
}
