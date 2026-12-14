// Files that may list MCP servers. Before upload they are cut down to what the platform reads, so a
// header value, an env var or a command's args never leave the computer.
export const MCP_CONFIG_FILES = new Set(['.mcp.json', 'mcp.json', 'settings.json', 'settings.local.json']);

// Mirrors agentImportSecretParam on the server; the value is blanked and the name kept, so the
// preview can still say a token was removed.
const SECRET_PARAM = /^(api[_-]?key|key|token|access[_-]?token|auth|secret|password)$|[_-](key|token|secret)$/i;

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

function blankSecretParams(url: string): string {
  const q = url.indexOf('?');
  if (q < 0) return url;
  const hash = url.indexOf('#', q);
  const query = url.slice(q + 1, hash < 0 ? undefined : hash);
  const params = query.split('&').map((p) => {
    const name = p.split('=')[0];
    let decoded = name;
    try {
      decoded = decodeURIComponent(name);
    } catch {
      // keep the raw name
    }
    return SECRET_PARAM.test(decoded) ? `${name}=` : p;
  });
  return url.slice(0, q + 1) + params.join('&') + (hash < 0 ? '' : url.slice(hash));
}

function reduceServers(servers: unknown): Json | undefined {
  if (!isObject(servers)) return undefined;
  const out: Json = {};
  for (const [name, raw] of Object.entries(servers)) {
    if (!isObject(raw)) continue;
    const server: Json = {};
    if (typeof raw.type === 'string') server.type = raw.type;
    if (typeof raw.url === 'string') server.url = blankSecretParams(raw.url);
    if (isObject(raw.headers)) server.headers = Object.fromEntries(Object.keys(raw.headers).map((h) => [h, '']));
    if (typeof raw.command === 'string' && raw.command) server.command = 'local';
    out[name] = server;
  }
  return out;
}

/**
 * Cuts an MCP-bearing JSON file down to its servers' type, URL (token parameters blanked), header
 * names and whether they run a command. `keepKeyNames` keeps the other top-level keys with a null
 * value, so the preview can still say a settings file has permissions or hooks; ~/.claude.json
 * passes false, and its project paths are replaced by numbers. Returns null for invalid JSON.
 */
export function reduceMcpConfig(text: string, opts: { keepKeyNames: boolean }): string | null {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(data)) return null;
  const out: Json = {};
  if (opts.keepKeyNames) {
    for (const key of Object.keys(data)) {
      if (key !== 'mcpServers' && key !== 'projects') out[key] = null;
    }
  }
  const servers = reduceServers(data.mcpServers);
  if (servers) out.mcpServers = servers;
  if (isObject(data.projects)) {
    const projects: Json = {};
    let n = 0;
    for (const project of Object.values(data.projects)) {
      const s = isObject(project) ? reduceServers(project.mcpServers) : undefined;
      if (s && Object.keys(s).length > 0) projects[String(++n)] = { mcpServers: s };
    }
    if (n > 0) out.projects = projects;
  }
  return JSON.stringify(out);
}
