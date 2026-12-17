#!/usr/bin/env node
/**
 * HugYourCompany MCP Server
 *
 * Supports three transport modes:
 * - STDIO (default): For local CLI usage with Claude Desktop
 * - HTTP: Streamable HTTP for remote/cloud deployment. Current MCP transport,
 *         and the one Claude/Cursor custom connectors expect from a URL.
 * - SSE:  Deprecated HTTP+Server-Sent Events, kept for existing clients
 *
 * Deployed as a hosted server at https://hugyc.io/mcp; clients connect by URL
 * and authenticate with a bearer API key. The npm package is not published, so run
 * from source when self-hosting:
 *
 * Usage:
 *   node dist/server.js                    # STDIO mode (default)
 *   node dist/server.js --transport=http   # Streamable HTTP on port 3001
 *   node dist/server.js --transport=sse    # Deprecated SSE mode
 *   node dist/server.js -t http -p 8080    # Streamable HTTP on custom port
 *
 * Environment Variables:
 *   HUGYOURCOMPANY_API_KEY   - Required: Your HugYourCompany API key
 *   HUGYOURCOMPANY_API_URL   - Optional: Custom API URL
 *   MCP_TRANSPORT         - Optional: 'stdio', 'http' or 'sse' (default: stdio)
 *   MCP_PORT              - Optional: Port for http/sse mode (default: 3001)
 *   MCP_HTTP_PATH         - Optional: Endpoint path for http mode (default: /mcp)
 *   MCP_CORS_ORIGINS      - Optional: Comma-separated CORS origins
 *   MCP_SESSION_TIMEOUT   - Optional: Idle session timeout in ms (default: 1800000)
 *   MCP_AUDIT_ENDPOINT    - Optional: Backend endpoint for audit log POST
 *   MCP_INTERNAL_SERVICE_KEY - Required in production: must match the Go
 *                              backend's INTERNAL_SERVICE_KEY
 *   MCP_UNSAFE_MODEL_CONFIRM - Development only: trust the model's own confirm
 *                              argument instead of human approval. Exits in production.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';

import { HugYourCompanyClient } from './client.js';
import { registerSearchTools } from './tools/search.js';
import { registerDocumentTools } from './tools/documents.js';
import { registerChatTools } from './tools/chat.js';
import { registerKnowledgeTools } from './tools/knowledge.js';
import { registerImportTools } from './tools/import.js';
import { registerWorkTools, WORK_ROUTES } from './tools/work.js';
import { registerActionTools, ACTION_ROUTES, runAction, type Approve } from './tools/actions.js';
import { registerDocumentResources } from './resources/documents.js';
import {
  getMergedConfig,
  createTransport,
  type TransportConfig,
} from './transports/index.js';
import { createSSETransport } from './transports/sse.js';
import { createStreamableHTTPTransport } from './transports/http.js';
import {
  checkToolScope,
  toolsForScopes,
  createScopeErrorResponse,
  SCOPE_ERROR_CODES,
} from './utils/scope-enforcement.js';
import { filterSensitiveContent, toToolResult, type ToolResult } from './utils/content-filter.js';
import {
  configureAuditLogger,
  logToolCall,
  logResourceRead,
  createTimer,
} from './utils/audit-logger.js';
import { MCPContext } from './utils/team-context.js';
import {
  checkPermission,
  canViewDocument,
  canEditCollection,
} from './utils/permission-check.js';
import { randomUUID } from 'crypto';
import { realpathSync, readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { assertUnsafeConfirmAllowed } from './utils/unsafe-confirm.js';
import { compileToolSchemas, validateArgs } from './utils/validate-args.js';
import { callExternalTool, isExternalTool, listExternalTools } from './tools/external.js';

// Generate a session ID for STDIO mode (one per process)
const stdioSessionId = randomUUID();

const config: TransportConfig = getMergedConfig(process.argv.slice(2));

const API_KEY = process.env.HUGYOURCOMPANY_API_KEY;
export const SERVER_VERSION: string = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
).version;

const API_BASE_URL = process.env.HUGYOURCOMPANY_API_URL || 'https://hugyc.io/api/v1';
const NODE_ENV = process.env.NODE_ENV || 'development';
const KEYS_URL = 'https://hugyc.io/api/keys';

export const SERVER_USAGE = `Usage: hugyourcompany-mcp [command] [options]

Commands:
  (none)                run the MCP server
  bridge                run an agent's turns on this machine (see: bridge --help)
  import                upload your Claude Code and Cursor configuration (see: import --help)

Server options:
  -t, --transport <t>   stdio (default), sse or http
  -p, --port <n>        port for sse and http (default: 3001)
  -h, --help            show this help
  -v, --version         show the version

Environment:
  HUGYOURCOMPANY_API_KEY   your API key, from ${KEYS_URL}
  HUGYOURCOMPANY_API_URL   the platform's API (default: https://hugyc.io/api/v1)
`;

// Initialize client (only if API key is available)
const client = API_KEY ? new HugYourCompanyClient(API_KEY, API_BASE_URL, process.env.HUGYOURCOMPANY_RUN_ID) : null;

// Register all tools
export const tools = [
  ...registerSearchTools(),
  ...registerDocumentTools(),
  ...registerChatTools(),
  ...registerKnowledgeTools(),
  ...registerImportTools(),
  ...registerWorkTools(),
  ...registerActionTools(),
];

compileToolSchemas(tools);

// Register all resources
const resources = [...registerDocumentResources()];

/**
 * Build an MCP Server instance.
 *
 * STDIO passes no context: there is one process per user, identity comes from
 * the ambient API key, and the process-wide stdioSessionId is used for audit.
 *
 * Streamable HTTP passes the authenticated MCPContext for the session, which
 * turns on scope enforcement, per-tool permission checks and attributed audit
 * logging. One Server instance is built per session, so contexts never mix.
 */
export function createMcpServer(context?: MCPContext, viewerToken?: string): Server {
  // Data calls go out under the CALLER's credential when we have one. The Go
  // API scopes results by the team attached to the key on the request
  // (middleware.GetTeamIDFromContext), so using the server's own key here
  // would hand every session the service account's view of the data instead
  // of the user's. Falls back to the service client only for STDIO, where the
  // process already belongs to exactly one user.
  const sessionClient = viewerToken
    ? new HugYourCompanyClient(viewerToken, API_BASE_URL)
    : client;
  const mcpServer = new Server(
    {
      name: 'hugyourcompany',
      version: SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    }
  );

  // Client capabilities only exist after the handshake, so this is resolved per call.
  const approverFor = (): Approve | undefined =>
    mcpServer.getClientCapabilities()?.elicitation
      ? async (message) => {
          const result = await mcpServer.elicitInput({
            message,
            requestedSchema: {
              type: 'object',
              properties: { approve: { type: 'boolean', title: 'Approve this action' } },
              required: ['approve'],
            },
          });
          return result.action === 'accept' && result.content?.approve === true;
        }
      : undefined;

  const auditSessionId = context?.sessionId ?? stdioSessionId;
  const auditIdentity = {
    userId: context?.userId,
    teamId: context && context.teamId !== 0 ? String(context.teamId) : undefined,
  };

  // Inside a bridge run (STDIO with the run the bridge started), the agent also gets the external
  // tools its organization gave it. The bridge starts a fresh process for every turn, so the list is
  // read once per turn.
  let external: Promise<Awaited<ReturnType<typeof listExternalTools>>> | undefined;
  mcpServer.setRequestHandler(ListToolsRequestSchema, async () => {
    if (context) return { tools: toolsForScopes(tools, context.scopes) };
    if (!sessionClient?.runId) return { tools };
    external ??= listExternalTools(sessionClient);
    return { tools: [...tools, ...(await external)] };
  });

  // Handle tool calls (with audit logging)
  mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const timer = createTimer();
    let success = true;
    let errorCode: string | undefined;

    try {
      // Authenticated transports enforce token scopes before dispatch.
      if (context) {
        const scopeCheck = checkToolScope(name, context.scopes);
        if (!scopeCheck.authorized) {
          success = false;
          errorCode = 'SCOPE_DENIED';
          throw new McpError(
            scopeCheck.unknownTool
              ? SCOPE_ERROR_CODES.UNKNOWN_TOOL
              : SCOPE_ERROR_CODES.INSUFFICIENT_SCOPE,
            scopeCheck.errorMessage || 'Access denied',
            {
              requiredScopes: scopeCheck.requiredScopes,
              userScopes: scopeCheck.userScopes,
            }
          );
        }
      }

      const result = await handleToolCall(
        name,
        args as Record<string, unknown> | undefined,
        context,
        sessionClient,
        approverFor()
      );
      if (result.isError) {
        success = false;
        errorCode = 'TOOL_ERROR';
      }
      return result;
    } catch (error) {
      success = false;
      if (error instanceof McpError) {
        throw error;
      }
      errorCode = error instanceof Error ? error.name : 'UNKNOWN_ERROR';
      const message = error instanceof Error ? error.message : 'Unknown error';
      return {
        content: [
          {
            type: 'text',
            text: `Error: ${message}`,
          },
        ],
        isError: true,
      };
    } finally {
      logToolCall(
        auditSessionId,
        name,
        args as Record<string, unknown> | undefined,
        success,
        timer.elapsed(),
        { errorCode, ...auditIdentity }
      );
    }
  });

  // Handle resource listing
  mcpServer.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources,
  }));

  // Handle resource reading (with audit logging)
  mcpServer.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const { uri } = request.params;
    const timer = createTimer();
    let success = true;
    let errorCode: string | undefined;

    try {
      const result = await executeResourceRead(uri, sessionClient);
      return result;
    } catch (error) {
      success = false;
      errorCode = error instanceof Error ? error.name : 'UNKNOWN_ERROR';
      const message = error instanceof Error ? error.message : 'Unknown error';
      throw new Error(`Failed to read resource: ${message}`);
    } finally {
      logResourceRead(auditSessionId, uri, success, timer.elapsed(), {
        errorCode,
        ...auditIdentity,
      });
    }
  });

  return mcpServer;
}

// Execute tool call (shared logic without audit logging)
async function executeToolCall(
  name: string,
  args: Record<string, unknown> | undefined,
  activeClient: HugYourCompanyClient | null,
  approve?: Approve
): Promise<ToolResult> {
  // Check if client is available (requires API key)
  if (!activeClient) {
    return {
      content: [
        {
          type: 'text',
          text: `Error: MCP tools are unavailable. HUGYOURCOMPANY_API_KEY environment variable is not set.\n\nTo enable MCP tools:\n1. Get your API key from: ${KEYS_URL}\n2. Set: export HUGYOURCOMPANY_API_KEY=your-api-key\n3. Restart the MCP server`,
        },
      ],
      isError: true,
    };
  }

  // From here on, client is guaranteed to be non-null due to the check above
  const safeClient = activeClient!;

  switch (name) {
    case 'search_docs':
      const searchResults = await safeClient.search(
        (args ?? {}) as {
          query: string;
          collection_id?: number;
          doc_type?: string;
          tags?: string[];
          limit?: number;
        }
      );
      return toToolResult(searchResults);

    case 'get_document':
      const doc = await safeClient.getDocument(args?.id as string);
      return toToolResult(doc);

    case 'list_documents':
      const listArgs = (args ?? {}) as { collection_id?: number; page?: number; per_page?: number };
      const docs = await safeClient.listDocuments(listArgs.collection_id, listArgs.page, listArgs.per_page);
      return toToolResult(docs);

    case 'chat':
      const chatArgs = (args ?? {}) as {
        message: string;
        conversation_id?: string;
        collection_id?: number;
        include_sources?: boolean;
      };
      const chatResponse = await safeClient.chat({
        message: chatArgs.message,
        conversation_id: chatArgs.conversation_id,
        collection_id: chatArgs.collection_id,
        include_sources: chatArgs.include_sources,
      });
      return toToolResult(chatResponse);

    case 'list_collections':
      const collections = await safeClient.listCollections();
      return toToolResult(collections);

    case 'knowledge_query':
      const knowledgeArgs = (args ?? {}) as { query: string; top_k?: number; generate_answer?: boolean };
      const knowledgeResults = await safeClient.knowledgeQuery({
        query: knowledgeArgs.query,
        top_k: knowledgeArgs.top_k,
        generate_answer: knowledgeArgs.generate_answer,
      });
      return toToolResult(knowledgeResults);

    case 'list_personas':
      const personaArgs = (args ?? {}) as { type?: string; limit?: number };
      const personas = await safeClient.listPersonas(personaArgs.type, personaArgs.limit);
      return toToolResult(personas);

    case 'get_persona':
      const persona = await safeClient.getPersona(args?.id as number);
      return toToolResult(persona);

    case 'create_document':
      const createArgs = (args ?? {}) as {
        title: string;
        content: string;
        doc_type?: 'guide' | 'tutorial' | 'reference' | 'faq' | 'api' | 'changelog';
        tags?: string[];
        collection_id?: number;
      };
      const newDoc = await safeClient.createDocument({
        title: createArgs.title,
        content: createArgs.content,
        doc_type: createArgs.doc_type,
        tags: createArgs.tags,
        status: 'draft', // Always create as draft for safety
        collection_id: createArgs.collection_id,
      });
      return toToolResult(newDoc);

    case 'update_document': {
      const { id, ...fields } = (args ?? {}) as Record<string, unknown>;
      const updated = await safeClient.updateDocument(id as string, fields);
      return toToolResult(updated);
    }

    case 'import_structure':
    case 'import_tasks':
    case 'import_relationships':
    case 'import_attachments':
    case 'import_docs': {
      const { organization_id, ...body } = (args ?? {}) as Record<string, unknown>;
      const result = await safeClient.importBatch(
        name.replace('import_', '') as 'structure' | 'tasks' | 'relationships' | 'attachments' | 'docs',
        body,
        organization_id as number | undefined
      );
      return toToolResult(result);
    }

    default: {
      const input = (args ?? {}) as Record<string, unknown>;
      if (isExternalTool(name)) {
        return callExternalTool(safeClient, name, input);
      }
      const action = ACTION_ROUTES[name];
      if (action) {
        const result = await runAction(name, input, safeClient, approve);
        return toToolResult(result);
      }
      const route = WORK_ROUTES[name];
      if (!route) throw new Error(`Unknown tool: ${name}`);
      const result = await safeClient.get(
        route.path(input),
        Object.fromEntries(route.query.filter((k) => input[k] != null).map((k) => [k, String(input[k])]))
      );
      return toToolResult(result);
    }
  }
}

// Execute resource read (shared logic without audit logging)
async function executeResourceRead(
  uri: string,
  activeClient: HugYourCompanyClient | null
): Promise<{ contents: Array<{ uri: string; mimeType: string; text: string }> }> {
  if (!activeClient) {
    throw new Error('MCP client unavailable: no credential for this session');
  }

  const match = uri.match(/^hugyourcompany:\/\/documents\/(.+)$/);
  if (match) {
    const doc = await activeClient.getDocument(match[1]);
    // Filter sensitive content from document title and content
    const filteredTitle = filterSensitiveContent(doc.title);
    const filteredContent = filterSensitiveContent(doc.content);
    return {
      contents: [
        {
          uri,
          mimeType: 'text/markdown',
          text: `# ${filteredTitle}\n\n${filteredContent}`,
        },
      ],
    };
  }
  throw new Error(`Unknown resource: ${uri}`);
}

// Message handler for SSE transport (with audit logging and team context)
export async function handleMCPMessage(
  message: unknown,
  context: MCPContext,
  viewerToken?: string
): Promise<unknown> {
  // Same rule as createMcpServer: the caller's credential drives data access.
  const sessionClient = viewerToken
    ? new HugYourCompanyClient(viewerToken, API_BASE_URL)
    : client;
  // Parse the JSON-RPC message
  const rpcMessage = message as {
    jsonrpc: string;
    id?: string | number;
    method: string;
    params?: unknown;
  };

  // Extract context values for audit logging
  const { sessionId, userId, teamId, scopes } = context;

  // Route to appropriate handler based on method
  try {
    switch (rpcMessage.method) {
      case 'tools/list':
        return {
          jsonrpc: '2.0',
          id: rpcMessage.id,
          result: { tools: toolsForScopes(tools, scopes) },
        };

      case 'tools/call':
        const toolParams = rpcMessage.params as { name: string; arguments?: unknown };
        const timer = createTimer();
        let success = true;
        let errorCode: string | undefined;

        try {
          // Enforce scope check before executing tool
          const scopeCheck = checkToolScope(toolParams.name, scopes);
          if (!scopeCheck.authorized) {
            success = false;
            errorCode = 'SCOPE_DENIED';
            return createScopeErrorResponse(rpcMessage.id, scopeCheck);
          }

          // Execute tool call with context for permission checks. Data access
          // runs under the caller's own credential via sessionClient.
          const toolResult = await handleToolCall(
            toolParams.name,
            toolParams.arguments,
            context,
            sessionClient
          );
          if (toolResult.isError) {
            success = false;
            errorCode = 'TOOL_ERROR';
          }
          return {
            jsonrpc: '2.0',
            id: rpcMessage.id,
            result: toolResult,
          };
        } finally {
          logToolCall(
            sessionId,
            toolParams.name,
            toolParams.arguments as Record<string, unknown> | undefined,
            success,
            timer.elapsed(),
            {
              userId,
              teamId: teamId !== 0 ? String(teamId) : undefined,
              errorCode,
            }
          );
        }

      case 'resources/list':
        return {
          jsonrpc: '2.0',
          id: rpcMessage.id,
          result: { resources },
        };

      case 'resources/read':
        const resourceParams = rpcMessage.params as { uri: string };
        const resourceTimer = createTimer();
        let resourceSuccess = true;
        let resourceErrorCode: string | undefined;

        try {
          const resourceResult = await handleResourceRead(resourceParams.uri, sessionClient);
          return {
            jsonrpc: '2.0',
            id: rpcMessage.id,
            result: resourceResult,
          };
        } catch (error) {
          resourceSuccess = false;
          resourceErrorCode = error instanceof Error ? error.name : 'UNKNOWN_ERROR';
          throw error;
        } finally {
          logResourceRead(sessionId, resourceParams.uri, resourceSuccess, resourceTimer.elapsed(), {
            userId,
            teamId: teamId !== 0 ? String(teamId) : undefined,
            errorCode: resourceErrorCode,
          });
        }

      case 'initialize':
        return {
          jsonrpc: '2.0',
          id: rpcMessage.id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: {
              tools: {},
              resources: {},
            },
            serverInfo: {
              name: 'hugyourcompany',
              version: SERVER_VERSION,
            },
          },
        };

      case 'initialized':
        // Client acknowledgment - no response needed for notification
        return {
          jsonrpc: '2.0',
          id: rpcMessage.id,
          result: {},
        };

      default:
        return {
          jsonrpc: '2.0',
          id: rpcMessage.id,
          error: {
            code: -32601,
            message: `Method not found: ${rpcMessage.method}`,
          },
        };
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    return {
      jsonrpc: '2.0',
      id: rpcMessage.id,
      error: {
        code: -32603,
        message: errorMessage,
      },
    };
  }
}

// Tool call handler (extracted for reuse in SSE transport)
// Note: Scope checking is handled by the caller (handleMCPMessage) before invoking this
// Permission checks are applied when context is provided (SSE transport with auth)
async function handleToolCall(
  name: string,
  args: unknown,
  context: MCPContext | undefined,
  activeClient: HugYourCompanyClient | null,
  approve?: Approve
): Promise<ToolResult> {
  try {
    // The platform validates an external tool's arguments against the schema it listed.
    const argsError = isExternalTool(name) && !context ? null : validateArgs(name, args);
    if (argsError) {
      return {
        content: [{ type: 'text', text: `Invalid arguments: ${argsError}` }],
        isError: true,
      };
    }

    const typedArgs = args as Record<string, unknown> | undefined;

    // Permission checks for SSE transport (when context is available). A context with neither a
    // team nor an organization has nothing to isolate by, so it is refused rather than left unchecked.
    if (context) {
      if (!context.userId || (!context.teamId && !context.organizationId)) {
        return {
          content: [{ type: 'text', text: 'Permission denied: no team or organization context' }],
          isError: true,
        };
      }
      const permissionError = await checkToolPermissions(name, typedArgs, context);
      if (permissionError) {
        return {
          content: [{ type: 'text', text: `Permission denied: ${permissionError}` }],
          isError: true,
        };
      }
    }

    return await executeToolCall(name, typedArgs, activeClient, approve);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return {
      content: [{ type: 'text', text: `Error: ${message}` }],
      isError: true,
    };
  }
}

// Check permissions for specific tools before execution
async function checkToolPermissions(
  toolName: string,
  args: Record<string, unknown> | undefined,
  context: MCPContext
): Promise<string | null> {
  const { userId, teamId, organizationId } = context;

  switch (toolName) {
    case 'get_document': {
      // Check view permission on document
      const documentId = args?.id as string | undefined;
      if (documentId) {
        const canView = await canViewDocument(userId, teamId, organizationId, documentId, API_BASE_URL);
        if (!canView) {
          return `You do not have permission to view document '${documentId}'`;
        }
      }
      break;
    }

    case 'create_document': {
      // Check edit permission on collection if collection_id is provided
      const collectionId = args?.collection_id as number | undefined;
      if (collectionId !== undefined) {
        const canEdit = await canEditCollection(userId, teamId, organizationId, collectionId, API_BASE_URL);
        if (!canEdit) {
          return `You do not have permission to create documents in collection '${collectionId}'`;
        }
      }
      break;
    }

    // search_docs: No check needed - backend filters by team
    // list_documents: No check needed - backend filters by team
    // Other tools: No permission checks required
  }

  return null; // Permission granted
}

// Resource read handler (extracted for reuse in SSE transport)
async function handleResourceRead(
  uri: string,
  activeClient: HugYourCompanyClient | null
): Promise<{ contents: Array<{ uri: string; mimeType: string; text: string }> }> {
  return executeResourceRead(uri, activeClient);
}

// Start server
async function main() {
  configureAuditLogger({
    logToStderr: true,
    enableBackendPost: !!process.env.MCP_AUDIT_ENDPOINT,
    auditEndpoint: process.env.MCP_AUDIT_ENDPOINT,
    apiKey: process.env.HUGYOURCOMPANY_API_KEY,
  });

  // Only STDIO needs a server-held credential: there is no per-request identity
  // there, so the process's own key IS the user's key. The HTTP and SSE
  // transports build a client per session from the caller's bearer token, so a
  // server-held key would be both unused and an unnecessary standing privilege.
  if (!API_KEY) {
    if (NODE_ENV === 'production' && config.type === 'stdio') {
      console.error('Error: HUGYOURCOMPANY_API_KEY environment variable is required in production');
      console.error('');
      console.error(`Get your API key from: ${KEYS_URL}`);
      process.exit(1);
    } else if (config.type === 'stdio') {
      // Development mode: log warning but continue without API key
      console.warn('⚠️  WARNING: HUGYOURCOMPANY_API_KEY not set. MCP tools will be unavailable.');
      console.warn('   To enable MCP tools in development, set: export HUGYOURCOMPANY_API_KEY=your-api-key');
      console.warn(`   Get your API key from: ${KEYS_URL}`);
    }
  }
  
  if ((config.type === 'http' || config.type === 'sse') && !process.env.MCP_INTERNAL_SERVICE_KEY) {
    const msg = 'MCP_INTERNAL_SERVICE_KEY is not set: every token validation will be rejected by the backend (HTTP 503 to clients).';
    if (NODE_ENV === 'production') {
      console.error(`Error: ${msg}`);
      process.exit(1);
    }
    console.warn(`WARNING: ${msg}`);
  }
  
  const unsafeConfirm = assertUnsafeConfirmAllowed(process.env);
  if (unsafeConfirm.error) {
    console.error(`Error: ${unsafeConfirm.error} Refusing to start.`);
    process.exit(1);
  }
  if (unsafeConfirm.enabled) {
    console.warn('WARN: MCP_UNSAFE_MODEL_CONFIRM=true: destructive and external actions trust the model\'s own confirm argument. Development only.');
  }

  console.error(`HugYourCompany MCP Server v${SERVER_VERSION}`);
  console.error(`Transport: ${config.type}`);
  console.error(`API URL: ${API_BASE_URL}`);
  console.error('');

  if (config.type === 'stdio') {
    // STDIO transport for local CLI usage
    const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
    const transport = new StdioServerTransport();
    await createMcpServer().connect(transport);
    console.error('Running on STDIO transport');
  } else if (config.type === 'sse') {
    // Deprecated HTTP+SSE transport, kept for existing clients
    const sseConfig = {
      port: config.port || 3001,
      apiBaseUrl: API_BASE_URL,
      corsOrigins: config.corsOrigins,
      sessionTimeout: config.sessionTimeout,
    };

    const { start } = createSSETransport(sseConfig, handleMCPMessage);
    await start();
  } else if (config.type === 'http') {
    // Streamable HTTP transport for remote/cloud deployment. This is what
    // Claude and Cursor custom connectors expect when given a bare URL.
    const httpConfig = {
      port: config.port || 3001,
      apiBaseUrl: API_BASE_URL,
      corsOrigins: config.corsOrigins,
      sessionTimeout: config.sessionTimeout,
      endpointPath: config.endpointPath,
    };

    const { start } = createStreamableHTTPTransport(httpConfig, (context, viewerToken) =>
      createMcpServer(context, viewerToken)
    );
    await start();
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'bridge') {
    // Loaded only here, so the MCP server never pulls in the bridge's dependencies.
    import('./bridge/index.js')
      .then(({ runBridge }) =>
        runBridge(process.argv.slice(3), { script: fileURLToPath(import.meta.url), version: SERVER_VERSION })
      )
      .then((code) => process.exit(code))
      .catch((error) => {
        console.error('Fatal error:', error);
        process.exit(1);
      });
  } else if (process.argv[2] === 'import') {
    import('./import/index.js')
      .then(({ runImport }) => runImport(process.argv.slice(3)))
      .then((code) => process.exit(code))
      .catch((error) => {
        console.error('Fatal error:', error);
        process.exit(1);
      });
  } else if (process.argv[2] === '-h' || process.argv[2] === '--help') {
    process.stdout.write(SERVER_USAGE);
  } else if (process.argv[2] === '-v' || process.argv[2] === '--version') {
    process.stdout.write(`${SERVER_VERSION}\n`);
  } else {
    main().catch((error) => {
      console.error('Fatal error:', error);
      process.exit(1);
    });
  }
}
