/**
 * HTTP+SSE Transport for HugYourDocs MCP Server
 *
 * @deprecated The MCP spec replaced HTTP+SSE with Streamable HTTP
 * (see ./http.ts). Kept only for existing clients; new work goes in http.ts.
 *
 * Implements Server-Sent Events transport for remote/cloud deployment.
 * - GET /sse - SSE connection endpoint
 * - POST /messages - Client message endpoint
 */

import express, { Request, Response } from 'express';
import { randomUUID } from 'crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { MCPContext, buildMCPContext } from '../utils/team-context.js';
import {
  authMiddleware,
  corsMiddleware,
  MAX_JSON_BODY,
  parseCorsOrigins,
  sessionBelongsTo,
  type AuthenticatedRequest,
} from './auth.js';
import { auditLog } from '../utils/audit-logger.js';

// ============================================================================
// SESSION MANAGEMENT
// ============================================================================

// Session storage for active SSE connections
interface SSESession {
  id: string;
  response: Response;
  userId?: string;
  teamId?: number;
  scopes?: string[];
  context?: MCPContext;
  createdAt: Date;
  lastActivity: Date;
}

const sessions = new Map<string, SSESession>();


// ============================================================================
// CONFIGURATION
// ============================================================================

export interface SSETransportConfig {
  port: number;
  apiBaseUrl: string;
  corsOrigins?: string[];
  sessionTimeout?: number; // in milliseconds
}

// Parse CORS origins from environment
const configuredCorsOrigins = parseCorsOrigins();

const DEFAULT_CONFIG: Partial<SSETransportConfig> = {
  port: 3001,
  corsOrigins: configuredCorsOrigins.length > 0 ? configuredCorsOrigins : undefined,
  sessionTimeout: 30 * 60 * 1000, // 30 minutes
};


/**
 * Clean up expired sessions
 */
function cleanupSessions(timeout: number) {
  const now = Date.now();
  for (const [sessionId, session] of sessions.entries()) {
    if (now - session.lastActivity.getTime() > timeout) {
      console.log(`Cleaning up expired session: ${sessionId}`);
      session.response.end();
      sessions.delete(sessionId);
    }
  }
}

/**
 * Message handler type for processing incoming MCP messages
 * Now accepts full MCPContext for tenant isolation and audit logging
 */
type MessageHandler = (
  message: unknown,
  context: MCPContext,
  viewerToken?: string
) => Promise<unknown>;

/**
 * Creates and starts the HTTP+SSE transport server
 */
export function createSSETransport(
  config: SSETransportConfig,
  messageHandler: MessageHandler
): { app: express.Application; start: () => Promise<void> } {
  const mergedConfig = { ...DEFAULT_CONFIG, ...config };
  const app = express();

  // Middleware
  app.use(express.json({ limit: MAX_JSON_BODY }));
  app.use(corsMiddleware(mergedConfig.corsOrigins));

  // Health check endpoint (no auth required)
  app.get('/health', (_req, res) => {
    res.json({
      status: 'healthy',
      transport: 'sse',
      activeSessions: sessions.size,
      timestamp: new Date().toISOString(),
    });
  });

  // SSE endpoint - establishes Server-Sent Events connection
  app.get('/sse', authMiddleware(mergedConfig.apiBaseUrl), (req, res) => {
    const authReq = req as AuthenticatedRequest;
    const sessionId = randomUUID();

    // Build full MCP context from validation result
    const context = authReq.tokenValidation
      ? buildMCPContext(sessionId, authReq.tokenValidation)
      : null;

    // Set SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Session-ID', sessionId);

    // Disable response buffering
    res.flushHeaders();

    // Create session with full context
    const session: SSESession = {
      id: sessionId,
      response: res,
      userId: authReq.userId,
      teamId: authReq.teamId,
      scopes: authReq.scopes,
      context: context || undefined,
      createdAt: new Date(),
      lastActivity: new Date(),
    };
    sessions.set(sessionId, session);

    console.log(`SSE connection established: session=${sessionId}, user=${authReq.userId}, team=${authReq.teamId}`);

    // Send initial connection event
    res.write(`event: connected\n`);
    res.write(`data: ${JSON.stringify({ sessionId, timestamp: new Date().toISOString() })}\n\n`);

    // Send endpoint info for client to know where to POST messages
    res.write(`event: endpoint\n`);
    res.write(`data: ${JSON.stringify({ messagesEndpoint: '/messages' })}\n\n`);

    // Handle client disconnect
    req.on('close', () => {
      console.log(`SSE connection closed: session=${sessionId}`);
      sessions.delete(sessionId);
    });

    // Keep connection alive with periodic heartbeat
    const heartbeatInterval = setInterval(() => {
      if (sessions.has(sessionId)) {
        res.write(`:heartbeat\n\n`);
        session.lastActivity = new Date();
      } else {
        clearInterval(heartbeatInterval);
      }
    }, 30000); // 30 second heartbeat

    // Clean up interval on close
    req.on('close', () => {
      clearInterval(heartbeatInterval);
    });
  });

  // Messages endpoint - receives client messages and sends responses via SSE
  app.post('/messages', authMiddleware(mergedConfig.apiBaseUrl), async (req, res) => {
    const sessionId = req.headers['x-session-id'] as string;

    if (!sessionId) {
      res.status(400).json({
        error: {
          code: 'bad_request',
          message: 'Missing X-Session-ID header',
        },
      });
      return;
    }

    const session = sessions.get(sessionId);
    if (!session) {
      res.status(404).json({
        error: {
          code: 'session_not_found',
          message: 'SSE session not found. Please reconnect to /sse endpoint.',
        },
      });
      return;
    }

    const caller = req as AuthenticatedRequest;
    if (!sessionBelongsTo(session, caller)) {
      auditLog({
        timestamp: new Date().toISOString(),
        sessionId,
        userId: caller.userId,
        teamId: caller.teamId === undefined ? undefined : String(caller.teamId),
        tool: 'sse_messages',
        action: 'write',
        success: false,
        errorCode: 'SESSION_FORBIDDEN',
        durationMs: 0,
      });
      res.status(403).json({
        error: { code: 'forbidden', message: 'Session belongs to another user' },
      });
      return;
    }

    // Verify session has valid context
    if (!session.context) {
      res.status(401).json({
        error: {
          code: 'invalid_session',
          message: 'Session missing authentication context. Please reconnect.',
        },
      });
      return;
    }

    // Update session activity
    session.lastActivity = new Date();

    const message = req.body;
    const requestId = (message as { id?: string }).id || randomUUID();

    try {
      // Process the MCP message with full context
      const response = await messageHandler(message, session.context, (req as AuthenticatedRequest).token);

      // Send response via SSE
      session.response.write(`event: message\n`);
      session.response.write(`data: ${JSON.stringify(response)}\n\n`);

      // Acknowledge receipt via HTTP response
      res.status(202).json({
        status: 'accepted',
        requestId,
        sessionId,
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';

      // Send error via SSE
      session.response.write(`event: error\n`);
      session.response.write(`data: ${JSON.stringify({
        jsonrpc: '2.0',
        id: requestId,
        error: {
          code: -32603,
          message: errorMessage,
        },
      })}\n\n`);

      res.status(500).json({
        error: {
          code: 'internal_error',
          message: errorMessage,
          requestId,
        },
      });
    }
  });

  // Session info endpoint
  app.get('/sessions/:sessionId', authMiddleware(mergedConfig.apiBaseUrl), (req, res) => {
    const { sessionId } = req.params;
    const session = sessions.get(sessionId);

    if (!session) {
      res.status(404).json({
        error: {
          code: 'session_not_found',
          message: 'Session not found',
        },
      });
      return;
    }

    res.json({
      sessionId: session.id,
      userId: session.userId,
      teamId: session.teamId,
      scopes: session.scopes,
      createdAt: session.createdAt.toISOString(),
      lastActivity: session.lastActivity.toISOString(),
    });
  });

  // Start function
  const start = (): Promise<void> => {
    return new Promise((resolve) => {
      // Start session cleanup interval
      setInterval(() => {
        cleanupSessions(mergedConfig.sessionTimeout || 30 * 60 * 1000);
      }, 60000); // Check every minute

      app.listen(mergedConfig.port, () => {
        console.log(`HugYourDocs MCP Server (SSE) listening on port ${mergedConfig.port}`);
        console.log(`  SSE endpoint: http://localhost:${mergedConfig.port}/sse`);
        console.log(`  Messages endpoint: http://localhost:${mergedConfig.port}/messages`);
        console.log(`  Health check: http://localhost:${mergedConfig.port}/health`);
        resolve();
      });
    });
  };

  return { app, start };
}

/**
 * SSE Transport class that integrates with MCP Server
 */
export class SSEServerTransport {
  private config: SSETransportConfig;
  private server: Server | null = null;
  private pendingRequests = new Map<string, {
    resolve: (value: unknown) => void;
    reject: (reason: unknown) => void;
  }>();

  constructor(config: SSETransportConfig) {
    this.config = config;
  }

  /**
   * Creates the SSE server with message handling connected to MCP Server
   */
  createServer(mcpServer: Server): { app: express.Application; start: () => Promise<void> } {
    this.server = mcpServer;

    const handleMessage = async (message: unknown, context: MCPContext): Promise<unknown> => {
      // This will be connected to the MCP server's message handling
      // For now, we'll implement a basic JSON-RPC handling pattern
      const rpcMessage = message as {
        jsonrpc: string;
        id?: string | number;
        method: string;
        params?: unknown;
      };

      if (rpcMessage.jsonrpc !== '2.0') {
        throw new Error('Invalid JSON-RPC version');
      }

      // The actual message handling will be done by routing through the MCP SDK
      // This is a simplified implementation - in production, you'd integrate with
      // the MCP SDK's transport layer more deeply
      // Context is available for tenant isolation: context.teamId, context.userId
      return {
        jsonrpc: '2.0',
        id: rpcMessage.id,
        result: { received: true, method: rpcMessage.method },
      };
    };

    return createSSETransport(this.config, handleMessage);
  }
}

export default { createSSETransport, SSEServerTransport };
