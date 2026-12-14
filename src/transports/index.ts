/**
 * Transport Factory for HugYourCompany MCP Server
 *
 * Provides unified interface for selecting between STDIO, the deprecated
 * HTTP+SSE transport, and the current Streamable HTTP transport.
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { SSEServerTransport, type SSETransportConfig } from './sse.js';
import {
  createStreamableHTTPTransport,
  type HTTPTransportConfig,
  type MCPServerFactory,
} from './http.js';

export type TransportType = 'stdio' | 'sse' | 'http';

const TRANSPORT_TYPES: readonly TransportType[] = ['stdio', 'sse', 'http'];

/**
 * Type guard for user-supplied transport names (env var or CLI flag).
 */
export function isTransportType(value: string | undefined): value is TransportType {
  return !!value && (TRANSPORT_TYPES as readonly string[]).includes(value);
}

export interface TransportConfig {
  type: TransportType;
  // Network transport options (sse / http)
  port?: number;
  apiBaseUrl?: string;
  corsOrigins?: string[];
  sessionTimeout?: number;
  /** Streamable HTTP only: path the MCP endpoint is mounted on. Default '/mcp'. */
  endpointPath?: string;
}

/**
 * Environment variable configuration
 */
export function getTransportConfigFromEnv(): TransportConfig {
  const requested = process.env.MCP_TRANSPORT || 'stdio';

  if (!isTransportType(requested)) {
    throw new Error(
      `Invalid MCP_TRANSPORT value '${requested}'. Expected one of: ${TRANSPORT_TYPES.join(', ')}`
    );
  }

  return {
    type: requested,
    port: parseInt(process.env.MCP_PORT || '3001', 10),
    apiBaseUrl: process.env.HUGYOURCOMPANY_API_URL || 'https://hugyc.io/api/v1',
    corsOrigins: process.env.MCP_CORS_ORIGINS?.split(','),  // Let sse.ts handle defaults based on environment
    sessionTimeout: parseInt(process.env.MCP_SESSION_TIMEOUT || '1800000', 10), // 30 min default
    endpointPath: process.env.MCP_HTTP_PATH || '/mcp',
  };
}

/**
 * Parse CLI arguments for transport configuration
 */
export function parseCliArgs(args: string[]): Partial<TransportConfig> {
  const config: Partial<TransportConfig> = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === '--transport' || arg === '-t') {
      const value = args[i + 1];
      if (isTransportType(value)) {
        config.type = value;
        i++;
      }
    } else if (arg.startsWith('--transport=')) {
      const value = arg.split('=')[1];
      if (isTransportType(value)) {
        config.type = value;
      }
    } else if (arg === '--port' || arg === '-p') {
      config.port = parseInt(args[++i], 10);
    } else if (arg.startsWith('--port=')) {
      config.port = parseInt(arg.split('=')[1], 10);
    }
  }

  return config;
}

/**
 * Transport result type
 */
export type TransportResult =
  | {
      type: 'stdio';
      transport: StdioServerTransport;
    }
  | {
      type: 'sse';
      transport: SSEServerTransport;
      config: SSETransportConfig;
    }
  | {
      type: 'http';
      config: HTTPTransportConfig;
      /**
       * Streamable HTTP builds one MCP Server per authenticated session, so the
       * caller supplies the factory instead of receiving a prebuilt transport.
       */
      createServer: (
        serverFactory: MCPServerFactory
      ) => ReturnType<typeof createStreamableHTTPTransport>;
    };

/**
 * Create transport based on configuration
 */
export function createTransport(config: TransportConfig): TransportResult {
  switch (config.type) {
    case 'stdio':
      return {
        type: 'stdio',
        transport: new StdioServerTransport(),
      };

    case 'sse':
      const sseConfig: SSETransportConfig = {
        port: config.port || 3001,
        apiBaseUrl: config.apiBaseUrl || 'https://hugyc.io/api/v1',
        corsOrigins: config.corsOrigins,
        sessionTimeout: config.sessionTimeout,
      };

      return {
        type: 'sse',
        transport: new SSEServerTransport(sseConfig),
        config: sseConfig,
      };

    case 'http':
      const httpConfig: HTTPTransportConfig = {
        port: config.port || 3001,
        apiBaseUrl: config.apiBaseUrl || 'https://hugyc.io/api/v1',
        corsOrigins: config.corsOrigins,
        sessionTimeout: config.sessionTimeout,
        endpointPath: config.endpointPath,
      };

      return {
        type: 'http',
        config: httpConfig,
        createServer: (serverFactory: MCPServerFactory) =>
          createStreamableHTTPTransport(httpConfig, serverFactory),
      };

    default:
      throw new Error(`Unknown transport type: ${config.type}`);
  }
}

/**
 * Get merged configuration from environment and CLI
 */
export function getMergedConfig(cliArgs: string[]): TransportConfig {
  const envConfig = getTransportConfigFromEnv();
  const cliConfig = parseCliArgs(cliArgs);

  return {
    ...envConfig,
    ...cliConfig,
  };
}

export { SSEServerTransport, type SSETransportConfig } from './sse.js';
export {
  createStreamableHTTPTransport,
  type HTTPTransportConfig,
  type MCPServerFactory,
} from './http.js';
export { StdioServerTransport };
