/**
 * Content Filter Utility
 *
 * Redacts sensitive content from documents before exposing via MCP.
 * Patterns covered:
 * - API keys (hyd_sk_*, generic api_key/secret/token patterns)
 * - Passwords (password/passwd/pwd patterns)
 * - Connection strings (postgres://, mysql://, mongodb://, redis://)
 * - Internal IPs (10.x.x.x, 172.16-31.x.x, 192.168.x.x)
 */

// Redaction placeholder
const REDACTED = '[REDACTED]';

// Sensitive patterns with their regex matchers
const SENSITIVE_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  // HugYourDocs API keys
  { name: 'hyd_api_key', pattern: /hyd_sk_[a-zA-Z0-9_-]+/g },

  // Generic API key patterns (key=value, key:value, key="value")
  { name: 'api_key', pattern: /(?:api[_-]?key|apikey|api[_-]?secret|secret[_-]?key)\s*[:=]\s*["']?[a-zA-Z0-9_\-./+=]{8,}["']?/gi },

  // Generic secret/token patterns
  { name: 'secret', pattern: /(?:secret|token|auth[_-]?token|access[_-]?token|bearer)\s*[:=]\s*["']?[a-zA-Z0-9_\-./+=]{8,}["']?/gi },

  // Password patterns (password=value, pwd:value, passwd="value")
  { name: 'password', pattern: /(?:password|passwd|pwd)\s*[:=]\s*["']?[^\s"']{1,}["']?/gi },

  // PostgreSQL connection strings
  { name: 'postgres_uri', pattern: /postgres(?:ql)?:\/\/[^\s"'<>]+/gi },

  // MySQL connection strings
  { name: 'mysql_uri', pattern: /mysql:\/\/[^\s"'<>]+/gi },

  // MongoDB connection strings
  { name: 'mongodb_uri', pattern: /mongodb(?:\+srv)?:\/\/[^\s"'<>]+/gi },

  // Redis connection strings
  { name: 'redis_uri', pattern: /redis:\/\/[^\s"'<>]+/gi },

  // Internal IPs: 10.x.x.x
  { name: 'internal_ip_10', pattern: /\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g },

  // Internal IPs: 172.16.x.x - 172.31.x.x
  { name: 'internal_ip_172', pattern: /\b172\.(1[6-9]|2[0-9]|3[0-1])\.\d{1,3}\.\d{1,3}\b/g },

  // Internal IPs: 192.168.x.x
  { name: 'internal_ip_192', pattern: /\b192\.168\.\d{1,3}\.\d{1,3}\b/g },

  // AWS access keys
  { name: 'aws_key', pattern: /(?:AKIA|ABIA|ACCA|AGPA|AIDA|AIPA|AKIA|ANPA|ANVA|APKA|AROA|ASCA|ASIA)[A-Z0-9]{16}/g },

  // AWS secret keys (40 character base64)
  { name: 'aws_secret', pattern: /(?:aws[_-]?secret[_-]?(?:access[_-]?)?key)\s*[:=]\s*["']?[A-Za-z0-9/+=]{40}["']?/gi },

  // Private keys
  { name: 'private_key', pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g },
];

/**
 * Filters sensitive content from a string
 * @param content - The content to filter
 * @returns The filtered content with sensitive data redacted
 */
export function filterSensitiveContent(content: string): string {
  if (!content || typeof content !== 'string') {
    return content;
  }

  let filtered = content;

  for (const { pattern } of SENSITIVE_PATTERNS) {
    // Reset regex lastIndex for global patterns
    pattern.lastIndex = 0;
    filtered = filtered.replace(pattern, REDACTED);
  }

  return filtered;
}

/**
 * Recursively filters sensitive content from an object
 * Handles nested objects, arrays, and removes raw_content fields
 * @param obj - The object to filter
 * @returns A new object with sensitive data redacted
 */
export function filterSensitiveObject<T>(obj: T): T {
  if (obj === null || obj === undefined) {
    return obj;
  }

  if (typeof obj === 'string') {
    return filterSensitiveContent(obj) as T;
  }

  if (Array.isArray(obj)) {
    return obj.map(item => filterSensitiveObject(item)) as T;
  }

  if (typeof obj === 'object') {
    const filtered: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(obj)) {
      // Never expose raw_content field
      if (key === 'raw_content') {
        continue;
      }

      // Filter the value recursively
      filtered[key] = filterSensitiveObject(value);
    }

    return filtered as T;
  }

  return obj;
}

/**
 * Creates a safe JSON string with sensitive content filtered
 * @param obj - The object to stringify
 * @param space - Indentation space (same as JSON.stringify)
 * @returns JSON string with sensitive data redacted
 */
export function safeJsonStringify(obj: unknown, space?: number): string {
  const filtered = filterSensitiveObject(obj);
  return JSON.stringify(filtered, null, space);
}

export interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/**
 * Builds a successful tool result: the redacted JSON as a text block plus the
 * same redacted payload as structuredContent (arrays and primitives wrapped
 * as { result }), parsed from the text so both always agree.
 */
export function toToolResult(value: unknown): ToolResult {
  const text = safeJsonStringify(value, 2);
  if (text === undefined) {
    return { content: [{ type: 'text', text: String(text) }] };
  }
  const parsed: unknown = JSON.parse(text);
  const structuredContent =
    parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { result: parsed };
  return { content: [{ type: 'text', text }], structuredContent };
}
