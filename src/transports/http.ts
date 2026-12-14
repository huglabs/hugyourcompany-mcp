/**
 * Streamable HTTP Transport for HugYourDocs MCP Server
 *
 * Implements the current MCP "Streamable HTTP" transport (the successor to the
 * deprecated HTTP+SSE transport in ./sse.ts). This is the transport expected by
 * Claude and Cursor custom connectors, which are given a single URL instead of
 * an npx command.
 *
 * A single endpoint (default /mcp) serves all three verbs:
 * - POST   /mcp - client -> server JSON-RPC messages (initialize + everything else)
 * - GET    /mcp - server -> client SSE notification stream for an open session
 * - DELETE /mcp - explicit session termination
 * - GET    /health - unauthenticated liveness/readiness probe
 *
 * Auth and CORS are deliberately shared from ./auth.js so both transports share
 * one Bearer validation path (validateTokenWithContext) and one origin allowlist.
 */

import express, { Request, Response } from 'express';
import { randomUUID } from 'crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { MCPContext, buildMCPContext } from '../utils/team-context.js';
import {
  authMiddleware,
  corsMiddleware,
  MAX_JSON_BODY,
  parseCorsOrigins,
  type AuthenticatedRequest,
} from './auth.js';

// ============================================================================
// CONFIGURATION
// ============================================================================

export interface HTTPTransportConfig {
  port: number;
  apiBaseUrl: string;
  corsOrigins?: string[];
  sessionTimeout?: number; // in milliseconds
  /** Path the MCP endpoint is mounted on. Default: '/mcp' */
  endpointPath?: string;
}

/**
 * Factory that builds a fresh MCP Server bound to one authenticated session.
 *
 * Each Streamable HTTP session gets its own Server instance so that tool
 * dispatch, scope enforcement and audit logging all see the caller's real
 * MCPContext (userId / teamId / scopes) instead of a process-wide identity.
 */
export type MCPServerFactory = (context: MCPContext, viewerToken?: string) => Server | Promise<Server>;

/** Header carrying the session id, per the MCP Streamable HTTP spec. */
const SESSION_HEADER = 'mcp-session-id';

const DEFAULT_SESSION_TIMEOUT = 30 * 60 * 1000; // 30 minutes

// ============================================================================
// SESSION MANAGEMENT
// ============================================================================

interface HTTPSession {
  id: string;
  transport: StreamableHTTPServerTransport;
  server: Server;
  context: MCPContext;
  createdAt: Date;
  lastActivity: Date;
}

/**
 * JSON-RPC error envelope for failures raised before the SDK transport
 * takes over the request.
 */
function jsonRpcError(code: number, message: string) {
  return {
    jsonrpc: '2.0' as const,
    id: null,
    error: { code, message },
  };
}

// ============================================================================
// TRANSPORT
// ============================================================================

/**
 * Creates the Streamable HTTP transport server.
 */
export function createStreamableHTTPTransport(
  config: HTTPTransportConfig,
  serverFactory: MCPServerFactory
): { app: express.Application; start: () => Promise<void> } {
  const port = config.port || 3001;
  const endpointPath = config.endpointPath || '/mcp';
  const sessionTimeout = config.sessionTimeout ?? DEFAULT_SESSION_TIMEOUT;

  // Same allowlist semantics as the SSE transport: explicit config wins, else
  // fall back to MCP_CORS_ORIGINS / environment-aware defaults.
  const envOrigins = parseCorsOrigins();
  const corsOrigins = config.corsOrigins ?? (envOrigins.length > 0 ? envOrigins : undefined);

  const sessions = new Map<string, HTTPSession>();
  const app = express();

  app.use(express.json({ limit: MAX_JSON_BODY }));

  // Streamable HTTP additionally needs DELETE, the session header, and the
  // session header exposed so browser clients can read it off the initialize
  // response. Origin validation itself is unchanged.
  app.use(
    corsMiddleware(corsOrigins, {
      methods: 'GET, POST, DELETE, OPTIONS',
      allowedHeaders:
        'Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID',
      exposedHeaders: 'Mcp-Session-Id',
    })
  );

  // Health check endpoint (no auth required)
  app.get('/health', (_req, res) => {
    res.json({
      status: 'healthy',
      transport: 'http',
      activeSessions: sessions.size,
      timestamp: new Date().toISOString(),
    });
  });

  const requireAuth = authMiddleware(config.apiBaseUrl);

  /**
   * Resolve the session named by the Mcp-Session-Id header and verify it
   * belongs to the caller who just authenticated. Writes the error response
   * and returns null when the session cannot be used.
   */
  function resolveSession(req: Request, res: Response): HTTPSession | null {
    const authReq = req as AuthenticatedRequest;
    const sessionId = req.headers[SESSION_HEADER] as string | undefined;

    if (!sessionId) {
      res.status(400).json(jsonRpcError(-32000, `Missing ${SESSION_HEADER} header`));
      return null;
    }

    const session = sessions.get(sessionId);
    if (!session) {
      res
        .status(404)
        .json(jsonRpcError(-32001, 'Session not found or expired. Re-initialize the connection.'));
      return null;
    }

    // A valid token for user A must never be able to drive user B's session.
    if (session.context.userId !== authReq.userId) {
      res.status(403).json(jsonRpcError(-32003, 'Session does not belong to the authenticated user'));
      return null;
    }

    session.lastActivity = new Date();
    return session;
  }

  function closeSession(sessionId: string): void {
    const session = sessions.get(sessionId);
    if (!session) {
      return;
    }
    sessions.delete(sessionId);
    // Closing the Server also closes its bound transport.
    void session.server.close().catch((error: unknown) => {
      console.error(`Error closing MCP session ${sessionId}:`, error);
    });
  }

  // --------------------------------------------------------------------------
  // POST - client to server messages (including initialize)
  // --------------------------------------------------------------------------
  app.post(endpointPath, requireAuth, async (req, res) => {
    const authReq = req as AuthenticatedRequest;
    const sessionId = req.headers[SESSION_HEADER] as string | undefined;

    try {
      // Existing session: hand straight to its transport.
      if (sessionId) {
        const session = resolveSession(req, res);
        if (!session) {
          return;
        }
        await session.transport.handleRequest(req, res, req.body);
        return;
      }

      // No session header: only an initialize request may open one.
      if (!isInitializeRequest(req.body)) {
        res
          .status(400)
          .json(jsonRpcError(-32000, `Missing ${SESSION_HEADER} header for non-initialize request`));
        return;
      }

      const newSessionId = randomUUID();
      const context = authReq.tokenValidation
        ? buildMCPContext(newSessionId, authReq.tokenValidation)
        : null;

      if (!context) {
        res.status(401).json(jsonRpcError(-32002, 'Unable to establish authentication context'));
        return;
      }

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => newSessionId,
        onsessioninitialized: (id: string) => {
          console.log(
            `MCP session initialized: session=${id}, user=${context.userId}, team=${context.teamId}`
          );
        },
        onsessionclosed: (id: string) => {
          console.log(`MCP session closed by client: session=${id}`);
          sessions.delete(id);
        },
      });

      transport.onclose = () => {
        sessions.delete(newSessionId);
      };

      const mcpServer = await serverFactory(context, authReq.token);
      await mcpServer.connect(transport);

      sessions.set(newSessionId, {
        id: newSessionId,
        transport,
        server: mcpServer,
        context,
        createdAt: new Date(),
        lastActivity: new Date(),
      });

      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      console.error('Error handling MCP POST request:', message);
      if (!res.headersSent) {
        res.status(500).json(jsonRpcError(-32603, message));
      }
    }
  });

  // --------------------------------------------------------------------------
  // GET - server to client SSE notification stream
  // --------------------------------------------------------------------------
  app.get(endpointPath, requireAuth, async (req, res) => {
    const session = resolveSession(req, res);
    if (!session) {
      return;
    }

    try {
      await session.transport.handleRequest(req, res);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      console.error('Error handling MCP GET stream:', message);
      if (!res.headersSent) {
        res.status(500).json(jsonRpcError(-32603, message));
      }
    }
  });

  // --------------------------------------------------------------------------
  // DELETE - explicit session termination
  // --------------------------------------------------------------------------
  app.delete(endpointPath, requireAuth, async (req, res) => {
    const session = resolveSession(req, res);
    if (!session) {
      return;
    }

    try {
      await session.transport.handleRequest(req, res);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      console.error('Error handling MCP DELETE request:', message);
      if (!res.headersSent) {
        res.status(500).json(jsonRpcError(-32603, message));
      }
    } finally {
      closeSession(session.id);
    }
  });

  /**
   * Drop sessions that have been idle past the configured timeout.
   */
  function cleanupSessions(): void {
    const now = Date.now();
    for (const [sessionId, session] of sessions.entries()) {
      if (now - session.lastActivity.getTime() > sessionTimeout) {
        console.log(`Cleaning up expired MCP session: ${sessionId}`);
        closeSession(sessionId);
      }
    }
  }

  const start = (): Promise<void> => {
    return new Promise((resolve) => {
      setInterval(cleanupSessions, 60000); // Check every minute

      app.listen(port, () => {
        console.log(`HugYourDocs MCP Server (Streamable HTTP) listening on port ${port}`);
        console.log(`  MCP endpoint: http://localhost:${port}${endpointPath}`);
        console.log(`  Health check: http://localhost:${port}/health`);
        resolve();
      });
    });
  };

  return { app, start };
}

export default { createStreamableHTTPTransport };
