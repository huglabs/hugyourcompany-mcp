import { type Dirent, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { MCP_CONFIG_FILES, reduceMcpConfig } from './mcpConfig.js';

type Env = Record<string, string | undefined>;

export const IMPORT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_API_URL = 'https://hugyc.io/api/v1';

const SECRET_FILES = new Set(['.credentials.json', 'auth.json', 'cli-config.json', '.env']);
const IGNORED_DIRS = new Set(['node_modules', '.git', 'vendor']);
const CONFIG_TOP_FILES = new Set([
  'CLAUDE.md',
  'AGENTS.md',
  '.cursorrules',
  'mcp.json',
  '.mcp.json',
  'settings.json',
  'settings.local.json',
]);
const PROJECT_ROOT_FILES = new Set(['CLAUDE.md', 'AGENTS.md', '.cursorrules', '.mcp.json']);
const PROJECT_MAX_DEPTH = 6;

export const IMPORT_USAGE = `Usage: hugyourcompany-mcp import [options]

Uploads your local Claude Code and Cursor configuration for preview in the browser.
Credential files (.credentials.json, auth.json, cli-config.json, .env) are never opened.
MCP servers are sent as name, URL and header names only; header values, env and args stay here.

Options:
  --source <dir>        folder to scan (repeatable); default: ~/.claude, ~/.cursor and the
                        MCP servers of ~/.claude.json
  --org <id>            organization ID (required only if your key spans multiple orgs)
  --token <hyd_sk_...>  your API key with ai:generate; prefer HUGYOURCOMPANY_API_KEY
  -h, --help            show this help

Environment:
  HUGYOURCOMPANY_API_KEY   your personal API key (with the ai:generate scope)
  HUGYOURCOMPANY_API_URL   the platform's API (default: https://hugyc.io/api/v1)
`;

export interface ImportConfig {
  sources: string[];
  explicitSources: boolean;
  /** ~/.claude.json, read only for its MCP servers; set when no --source is given. */
  claudeJson?: string;
  orgId?: string;
  apiKey: string;
  apiUrl: string;
  previewEndpoint: string;
}

export interface ScannedImportFile {
  path: string;
  data: Buffer;
}

export interface ImportPreviewCreated {
  token: string;
  preview_url: string;
  expires_at: string;
  items_count: number;
  skipped_count: number;
}

export class ImportScanError extends Error {
  constructor(
    readonly code: 'not_found' | 'too_large',
    message: string
  ) {
    super(message);
  }
}

export function parseImportArgs(
  argv: string[],
  env: Env,
  defaults: { cwd: string; homedir: string }
): { config: ImportConfig } | { help: true } | { error: string } {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        source: { type: 'string', multiple: true },
        org: { type: 'string' },
        token: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    }));
  } catch (err) {
    return { error: (err as Error).message };
  }
  if (values.help) return { help: true };

  const apiKey = (values.token ?? env.HUGYOURCOMPANY_API_KEY ?? '').trim();
  if (!apiKey) {
    return { error: 'set HUGYOURCOMPANY_API_KEY to your personal API key (or pass --token)' };
  }

  const apiUrl = (env.HUGYOURCOMPANY_API_URL ?? '').trim() || DEFAULT_API_URL;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(apiUrl);
  } catch {
    return { error: `HUGYOURCOMPANY_API_URL is not a URL: ${apiUrl}` };
  }
  if (parsedUrl.protocol !== 'https:' && !(parsedUrl.protocol === 'http:' && isLocal(parsedUrl.hostname))) {
    return { error: 'refusing to send the key over plain http; use https' };
  }

  const orgId = values.org?.trim();
  if (orgId !== undefined && !/^[1-9]\d*$/.test(orgId)) {
    return { error: `--org must be a positive integer (got ${values.org})` };
  }

  const rawSources = (values.source ?? []).map((s) => s.trim()).filter(Boolean);
  const explicitSources = rawSources.length > 0;
  const sources = explicitSources
    ? rawSources.map((s) => (isAbsolute(s) ? s : resolve(defaults.cwd, s)))
    : [join(defaults.homedir, '.claude'), join(defaults.homedir, '.cursor')];

  const base = apiUrl.replace(/\/+$/, '');
  const previewEndpoint = orgId ? `${base}/agents/import/preview?organization_id=${orgId}` : `${base}/agents/import/preview`;

  return {
    config: {
      sources,
      explicitSources,
      claudeJson: explicitSources ? undefined : join(defaults.homedir, '.claude.json'),
      orgId,
      apiKey,
      apiUrl,
      previewEndpoint,
    },
  };
}

export function scanImportSources(
  sources: string[],
  opts: {
    explicit: boolean;
    maxBytes?: number;
    claudeJson?: string;
    /** A symlinked folder is followed only when it resolves inside this one (the home folder). */
    linkRoot?: string;
  }
): ScannedImportFile[] {
  const maxBytes = opts.maxBytes ?? IMPORT_MAX_BYTES;
  const files: ScannedImportFile[] = [];
  let totalBytes = 0;

  // Disambiguate non-dot root basenames if the user passes multiple --source folders with the same name.
  const baseCounts = new Map<string, number>();
  for (const root of sources) {
    const base = basename(root);
    if (base !== '.claude' && base !== '.cursor') {
      baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
    }
  }

  const tooLarge = () =>
    new ImportScanError('too_large', `configuration files exceed ${Math.round(maxBytes / (1024 * 1024))} MB`);

  const push = (relPath: string, data: Buffer) => {
    totalBytes += data.length;
    if (totalBytes > maxBytes) throw tooLarge();
    files.push({ path: relPath.replace(/\\/g, '/'), data });
  };

  const addFile = (fullPath: string, relPath: string) => {
    const fileName = basename(fullPath);
    if (SECRET_FILES.has(fileName)) return;
    const st = statSync(fullPath);
    if (!st.isFile()) return;
    if (totalBytes + st.size > maxBytes) throw tooLarge();
    let data = readFileSync(fullPath);
    if (MCP_CONFIG_FILES.has(fileName)) {
      const reduced = reduceMcpConfig(data.toString('utf8'), { keepKeyNames: true });
      if (reduced === null) return;
      data = Buffer.from(reduced);
    }
    push(relPath, data);
  };

  // Skills installed by `npx skills` are folder links from ~/.claude/skills into ~/.agents/skills, so
  // a symlinked folder is followed when it stays inside linkRoot. A symlinked file never is: its name
  // could hide a credential.
  const realOrNull = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return null;
    }
  };
  const linkRoot = opts.linkRoot ? realOrNull(opts.linkRoot) : null;
  const visited = new Set<string>();
  const isDir = (entry: Dirent, full: string): boolean => {
    if (!entry.isSymbolicLink()) return entry.isDirectory();
    const real = linkRoot ? realOrNull(full) : null;
    if (!linkRoot || !real || visited.has(real)) return false;
    const rel = relative(linkRoot, real);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || !statSync(real).isDirectory()) return false;
    visited.add(real);
    return true;
  };
  // A Dirent describes the link itself, so a symlinked file is never a file here.
  const isFile = (entry: Dirent) => entry.isFile();

  const scanConfigDir = (dir: string, prefix: string) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (SECRET_FILES.has(entry.name) || IGNORED_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      const rel = `${prefix}/${entry.name}`;
      if (isFile(entry)) {
        if (CONFIG_TOP_FILES.has(entry.name)) addFile(full, rel);
      } else if (isDir(entry, full)) {
        if (entry.name === 'agents') scanDirectMarkdown(full, rel);
        else if (entry.name === 'skills') scanSkillsDir(full, rel, 0);
        else if (entry.name === 'commands') scanRecursiveByExt(full, rel, ['.md'], 0);
        else if (entry.name === 'rules') scanRecursiveByExt(full, rel, ['.md', '.mdc'], 0);
      }
    }
  };

  const scanDirectMarkdown = (dir: string, prefix: string) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!isFile(entry) || !entry.name.endsWith('.md')) continue;
      addFile(join(dir, entry.name), `${prefix}/${entry.name}`);
    }
  };

  const scanSkillsDir = (dir: string, prefix: string, depth: number) => {
    if (depth > PROJECT_MAX_DEPTH) return;
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (SECRET_FILES.has(entry.name) || IGNORED_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      const rel = `${prefix}/${entry.name}`;
      if (isFile(entry) && depth >= 1 && entry.name === 'SKILL.md') {
        addFile(full, rel);
      } else if (isDir(entry, full)) {
        scanSkillsDir(full, rel, depth + 1);
      }
    }
  };

  const scanRecursiveByExt = (dir: string, prefix: string, exts: string[], depth: number) => {
    if (depth > PROJECT_MAX_DEPTH) return;
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (SECRET_FILES.has(entry.name) || IGNORED_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      const rel = `${prefix}/${entry.name}`;
      if (isFile(entry) && exts.some((ext) => entry.name.endsWith(ext))) {
        addFile(full, rel);
      } else if (isDir(entry, full)) {
        scanRecursiveByExt(full, rel, exts, depth + 1);
      }
    }
  };

  const scanProjectDir = (dir: string, prefix: string, depth: number) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (SECRET_FILES.has(entry.name) || IGNORED_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      const rel = `${prefix}/${entry.name}`;
      if (isFile(entry)) {
        if (PROJECT_ROOT_FILES.has(entry.name)) addFile(full, rel);
      } else if (isDir(entry, full)) {
        if (entry.name === '.claude' || entry.name === '.cursor') {
          scanConfigDir(full, rel);
        } else if (!entry.name.startsWith('.') && depth < PROJECT_MAX_DEPTH) {
          scanProjectDir(full, rel, depth + 1);
        }
      }
    }
  };

  for (let i = 0; i < sources.length; i++) {
    const root = sources[i];
    let st;
    try {
      st = lstatSync(root);
    } catch {
      if (opts.explicit) {
        throw new ImportScanError('not_found', `source directory does not exist: ${root}`);
      }
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      if (opts.explicit) {
        throw new ImportScanError('not_found', `source is not a directory: ${root}`);
      }
      continue;
    }
    const base = basename(root);
    if (base === '.claude' || base === '.cursor') {
      scanConfigDir(root, base);
    } else {
      const prefix = (baseCounts.get(base) ?? 0) > 1 ? `${i + 1}-${base}` : base;
      scanProjectDir(root, prefix, 0);
    }
  }

  // ~/.claude.json also holds the account and every project's history; only its MCP servers are
  // kept, without the project paths, and the file is never sent as it is.
  if (opts.claudeJson) {
    let st;
    try {
      st = lstatSync(opts.claudeJson);
    } catch {
      st = undefined;
    }
    if (st?.isFile()) {
      const reduced = reduceMcpConfig(readFileSync(opts.claudeJson, 'utf8'), { keepKeyNames: false });
      if (reduced !== null && reduced !== '{}') push('.claude.json', Buffer.from(reduced));
    }
  }

  return files;
}

export async function uploadImportPreview(
  config: ImportConfig,
  files: ScannedImportFile[],
  fetchImpl: typeof fetch = fetch
): Promise<ImportPreviewCreated> {
  const form = new FormData();
  for (const file of files) {
    form.append('files', new Blob([new Uint8Array(file.data)]), basename(file.path));
    form.append('paths', file.path);
  }
  const res = await fetchImpl(config.previewEndpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
    },
    body: form,
  });

  const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const errObj = payload.error as { code?: string; message?: string } | string | undefined;
    const code = typeof errObj === 'object' && errObj ? errObj.code : undefined;
    const msg =
      typeof errObj === 'object' && errObj?.message
        ? errObj.message
        : typeof errObj === 'string'
          ? errObj
          : `request failed (${res.status})`;
    const err = new Error(msg) as Error & { status?: number; code?: string };
    err.status = res.status;
    err.code = code;
    throw err;
  }

  return payload as unknown as ImportPreviewCreated;
}

export async function runImport(
  argv: string[],
  deps?: {
    env?: Env;
    cwd?: string;
    homedir?: string;
    fetchImpl?: typeof fetch;
    out?: (msg: string) => void;
    errOut?: (msg: string) => void;
  }
): Promise<number> {
  const out = deps?.out ?? ((m: string) => console.log(m));
  const errOut = deps?.errOut ?? ((m: string) => console.error(m));

  const parsed = parseImportArgs(argv, deps?.env ?? process.env, {
    cwd: deps?.cwd ?? process.cwd(),
    homedir: deps?.homedir ?? homedir(),
  });
  if ('help' in parsed) {
    out(IMPORT_USAGE);
    return 0;
  }
  if ('error' in parsed) {
    errOut(`Error: ${parsed.error}\n\n${IMPORT_USAGE}`);
    return 2;
  }

  let files: ScannedImportFile[];
  try {
    files = scanImportSources(parsed.config.sources, {
      explicit: parsed.config.explicitSources,
      claudeJson: parsed.config.claudeJson,
      linkRoot: deps?.homedir ?? homedir(),
    });
  } catch (err) {
    errOut(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return err instanceof ImportScanError && err.code === 'not_found' ? 2 : 1;
  }

  if (files.length === 0) {
    errOut(`Error: no Claude Code or Cursor configuration found in ${parsed.config.sources.join(', ')}`);
    return 1;
  }

  try {
    const created = await uploadImportPreview(parsed.config, files, deps?.fetchImpl);
    out(
      `Found ${created.items_count} item(s) to review` +
        (created.skipped_count > 0 ? ` (${created.skipped_count} not imported)` : '') +
        `.`
    );
    out(`Open this link to choose where each item goes and confirm (expires ${created.expires_at}):`);
    out(created.preview_url);
    return 0;
  } catch (err) {
    errOut(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

function isLocal(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}
