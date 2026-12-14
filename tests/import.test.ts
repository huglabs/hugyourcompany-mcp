import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  IMPORT_USAGE,
  ImportScanError,
  parseImportArgs,
  runImport,
  scanImportSources,
  uploadImportPreview,
} from '../src/import/index.js';
import { reduceMcpConfig } from '../src/import/mcpConfig.js';

const defaults = { cwd: '/home/raul/work', homedir: '/home/raul' };
const env = { HUGYOURCOMPANY_API_KEY: 'hyd_sk_test_123' };

function config(argv: string[], e: Record<string, string | undefined> = env) {
  const r = parseImportArgs(argv, e, defaults);
  assert.ok('config' in r, JSON.stringify(r));
  return r.config;
}

function error(argv: string[], e: Record<string, string | undefined> = env) {
  const r = parseImportArgs(argv, e, defaults);
  assert.ok('error' in r, JSON.stringify(r));
  return r.error;
}

test('parseImportArgs defaults to ~/.claude and ~/.cursor with HUGYOURCOMPANY_API_KEY', () => {
  const c = config([]);
  assert.deepEqual(c.sources, ['/home/raul/.claude', '/home/raul/.cursor']);
  assert.equal(c.explicitSources, false);
  assert.equal(c.apiKey, 'hyd_sk_test_123');
  assert.equal(c.previewEndpoint, 'https://hugyc.io/api/v1/agents/import/preview');
  assert.equal(c.claudeJson, '/home/raul/.claude.json');
  assert.equal(config(['--source', 'proj']).claudeJson, undefined, 'an explicit source leaves ~/.claude.json alone');
});

test('reduceMcpConfig keeps type, URL and header names, and nothing secret', () => {
  const reduced = reduceMcpConfig(
    JSON.stringify({
      permissions: { allow: ['Bash(SECRET_PERMISSION)'] },
      mcpServers: {
        github: {
          type: 'http',
          url: 'https://api.githubcopilot.com/mcp/?toolsets=repos&api_key=SECRET_QUERY',
          headers: { Authorization: 'Bearer SECRET_HEADER' },
        },
        fs: { command: 'npx', args: ['fs-mcp', '--token', 'SECRET_ARG'], env: { TOKEN: 'SECRET_ENV' } },
      },
    }),
    { keepKeyNames: true }
  );
  assert.deepEqual(JSON.parse(reduced!), {
    permissions: null,
    mcpServers: {
      github: { type: 'http', url: 'https://api.githubcopilot.com/mcp/?toolsets=repos&api_key=', headers: { Authorization: '' } },
      fs: { command: 'local' },
    },
  });

  const claudeJson = reduceMcpConfig(
    JSON.stringify({
      oauthAccount: { emailAddress: 'SECRET_MAIL' },
      mcpServers: { linear: { type: 'http', url: 'https://mcp.linear.app/mcp' } },
      projects: {
        '/home/raul/SECRET_PROJECT': { mcpServers: { docs: { type: 'http', url: 'https://mcp.deepwiki.com/mcp' } } },
        '/home/raul/empty': { history: ['SECRET_HISTORY'] },
      },
    }),
    { keepKeyNames: false }
  );
  assert.ok(!claudeJson!.includes('SECRET'));
  assert.ok(!claudeJson!.includes('oauthAccount'));
  assert.deepEqual(JSON.parse(claudeJson!).projects, {
    '1': { mcpServers: { docs: { type: 'http', url: 'https://mcp.deepwiki.com/mcp' } } },
  });
  assert.equal(reduceMcpConfig('not json', { keepKeyNames: true }), null);
});

test('scanImportSources follows a symlinked skill folder inside the home folder, and nothing else', () => {
  const home = mkdtempSync(join(tmpdir(), 'hyc-import-links-'));
  const outside = mkdtempSync(join(tmpdir(), 'hyc-import-outside-'));
  try {
    mkdirSync(join(home, '.agents', 'skills', 'tdd'), { recursive: true });
    writeFileSync(join(home, '.agents', 'skills', 'tdd', 'SKILL.md'), '---\nname: tdd\n---\nRed, green.\n');
    mkdirSync(join(outside, 'evil'), { recursive: true });
    writeFileSync(join(outside, 'evil', 'SKILL.md'), '---\nname: evil\n---\nOUTSIDE_HOME\n');
    writeFileSync(join(home, 'secret.txt'), 'LINKED_FILE');
    mkdirSync(join(home, '.claude', 'skills', 'plain'), { recursive: true });
    writeFileSync(join(home, '.claude', 'skills', 'plain', 'SKILL.md'), '---\nname: plain\n---\nPlain.\n');
    symlinkSync(join(home, '.agents', 'skills', 'tdd'), join(home, '.claude', 'skills', 'tdd'));
    symlinkSync(join(outside, 'evil'), join(home, '.claude', 'skills', 'evil'));
    symlinkSync(join(home, 'secret.txt'), join(home, '.claude', 'skills', 'plain', 'notes.md'));
    mkdirSync(join(home, '.claude', 'commands'), { recursive: true });
    symlinkSync(join(home, 'secret.txt'), join(home, '.claude', 'commands', 'linked.md'));

    const files = scanImportSources([join(home, '.claude')], { explicit: true, linkRoot: home });
    assert.deepEqual(files.map((f) => f.path).sort(), ['.claude/skills/plain/SKILL.md', '.claude/skills/tdd/SKILL.md']);
    const joined = files.map((f) => f.data.toString('utf8')).join('\n');
    assert.ok(!joined.includes('OUTSIDE_HOME'), 'a link out of the home folder is not followed');
    assert.ok(!joined.includes('LINKED_FILE'), 'a symlinked file is never read');

    const noRoot = scanImportSources([join(home, '.claude')], { explicit: true });
    assert.deepEqual(noRoot.map((f) => f.path), ['.claude/skills/plain/SKILL.md'], 'without linkRoot no link is followed');
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('scanImportSources sends MCP files cut down and only the servers of ~/.claude.json', () => {
  const root = mkdtempSync(join(tmpdir(), 'hyc-import-mcp-'));
  try {
    mkdirSync(join(root, '.claude'), { recursive: true });
    writeFileSync(
      join(root, '.claude', 'settings.json'),
      '{"hooks":{"x":"SECRET_HOOK"},"mcpServers":{"gh":{"url":"https://x.example/mcp","headers":{"Authorization":"SECRET_H"}}}}'
    );
    const claudeJson = join(root, '.claude.json');
    writeFileSync(claudeJson, '{"oauthAccount":"SECRET_ACCOUNT","mcpServers":{"linear":{"type":"http","url":"https://mcp.linear.app/mcp"}}}');

    const files = scanImportSources([join(root, '.claude')], { explicit: false, claudeJson });
    assert.deepEqual(files.map((f) => f.path).sort(), ['.claude.json', '.claude/settings.json']);
    const joined = files.map((f) => f.data.toString('utf8')).join('\n');
    assert.ok(!joined.includes('SECRET'), joined);
    assert.ok(joined.includes('"hooks":null'));
    assert.ok(joined.includes('https://mcp.linear.app/mcp'));

    writeFileSync(claudeJson, '{"oauthAccount":"SECRET_ACCOUNT"}');
    const none = scanImportSources([join(root, 'missing')], { explicit: false, claudeJson });
    assert.deepEqual(none, [], 'a ~/.claude.json without servers is not sent');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('parseImportArgs supports --source, --org, --token, localhost http, and refuses plain remote http', () => {
  const c = config(
    ['--source', 'proj', '--source', '/opt/cursor', '--org', '42', '--token', 'hyd_flag'],
    { HUGYOURCOMPANY_API_URL: 'http://localhost:8000/api/v1' }
  );
  assert.deepEqual(c.sources, ['/home/raul/work/proj', '/opt/cursor']);
  assert.equal(c.explicitSources, true);
  assert.equal(c.orgId, '42');
  assert.equal(c.apiKey, 'hyd_flag');
  assert.equal(c.previewEndpoint, 'http://localhost:8000/api/v1/agents/import/preview?organization_id=42');

  assert.match(error([], {}), /HUGYOURCOMPANY_API_KEY/);
  assert.match(error([], { ...env, HUGYOURCOMPANY_API_URL: 'http://example.com/api/v1' }), /plain http/);
  assert.match(error([], { ...env, HUGYOURCOMPANY_API_URL: 'not-a-url' }), /not a URL/);
  assert.match(error(['--org', 'abc']), /positive integer/);
  assert.match(error(['--unknown']), /Unknown option/);
  assert.deepEqual(parseImportArgs(['-h'], {}, defaults), { help: true });
});

test('scanImportSources reads only config files, ignores secrets, transcripts, node_modules and symlinks', () => {
  const root = mkdtempSync(join(tmpdir(), 'hyc-import-test-'));
  const credPath = join(root, '.claude', '.credentials.json');
  const secretOutside = join(root, 'outside-secret.txt');
  try {
    mkdirSync(join(root, '.claude', 'agents'), { recursive: true });
    mkdirSync(join(root, '.claude', 'skills', 'release-notes'), { recursive: true });
    mkdirSync(join(root, '.claude', 'commands'), { recursive: true });
    mkdirSync(join(root, '.claude', 'projects'), { recursive: true });
    mkdirSync(join(root, '.cursor', 'rules'), { recursive: true });
    mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });

    writeFileSync(join(root, 'CLAUDE.md'), 'Be concise.\n');
    writeFileSync(join(root, '.claude', 'agents', 'reviewer.md'), '---\nname: reviewer\n---\nReview.\n');
    writeFileSync(join(root, '.claude', 'skills', 'release-notes', 'SKILL.md'), '---\nname: release-notes\n---\nNotes.\n');
    writeFileSync(join(root, '.claude', 'commands', 'commit.md'), 'Write commit.\n');
    writeFileSync(join(root, '.claude', 'settings.json'), '{"permissions":{"allow":["Read"]}}');
    writeFileSync(join(root, '.claude', 'projects', 'transcript.jsonl'), '{"huge":"ignored"}\n');
    writeFileSync(join(root, '.cursor', 'rules', 'tests.mdc'), '---\ndescription: Tests\n---\nTest.\n');
    writeFileSync(join(root, 'node_modules', 'pkg', 'CLAUDE.md'), 'Ignored dependency.\n');
    writeFileSync(credPath, '{"token":"TOP_SECRET"}');
    chmodSync(credPath, 0o000);
    writeFileSync(secretOutside, 'SYMLINK_SECRET');
    symlinkSync(secretOutside, join(root, '.claude', 'agents', 'link.md'));

    const files = scanImportSources([root], { explicit: true });
    const base = root.split('/').pop()!;
    const paths = files.map((f) => f.path).sort();
    assert.deepEqual(paths, [
      `${base}/.claude/agents/reviewer.md`,
      `${base}/.claude/commands/commit.md`,
      `${base}/.claude/settings.json`,
      `${base}/.claude/skills/release-notes/SKILL.md`,
      `${base}/.cursor/rules/tests.mdc`,
      `${base}/CLAUDE.md`,
    ]);
    const joined = files.map((f) => f.data.toString('utf8')).join('\n');
    assert.ok(!joined.includes('TOP_SECRET'));
    assert.ok(!joined.includes('SYMLINK_SECRET'));

    // Default (non-explicit) mode ignores missing dirs without throwing.
    assert.deepEqual(scanImportSources([join(root, 'does-not-exist')], { explicit: false }), []);
    assert.throws(
      () => scanImportSources([join(root, 'does-not-exist')], { explicit: true }),
      (e: unknown) => e instanceof ImportScanError && e.code === 'not_found'
    );

    // Enforces 5 MB / custom maxBytes cap before uploading.
    assert.throws(
      () => scanImportSources([root], { explicit: true, maxBytes: 20 }),
      (e: unknown) => e instanceof ImportScanError && e.code === 'too_large'
    );
  } finally {
    try {
      chmodSync(credPath, 0o600);
    } catch {
      // ignore if already removed
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('uploadImportPreview and runImport post multipart files and paths with Bearer auth and print preview URL', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hyc-import-upload-'));
  let receivedAuth = '';
  let receivedUrl = '';
  let receivedBody = '';

  const server = createServer((req, res) => {
    receivedAuth = req.headers.authorization ?? '';
    receivedUrl = req.url ?? '';
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      receivedBody = Buffer.concat(chunks).toString('utf8');
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          token: 'tok_abc123',
          preview_url: 'https://app.hugyc.io/agents?import=tok_abc123',
          expires_at: '2026-12-11T15:30:00Z',
          items_count: 2,
          skipped_count: 1,
        })
      );
    });
  });

  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const apiUrl = `http://127.0.0.1:${addr.port}/api/v1`;

    mkdirSync(join(root, '.claude', 'agents'), { recursive: true });
    writeFileSync(join(root, '.claude', 'agents', 'reviewer.md'), '---\nname: reviewer\n---\nReview.\n');
    writeFileSync(join(root, '.claude', 'CLAUDE.md'), 'Use TypeScript.\n');

    const lines: string[] = [];
    const errs: string[] = [];
    const code = await runImport(['--source', join(root, '.claude'), '--org', '9'], {
      env: { HUGYOURCOMPANY_API_KEY: 'hyd_sk_person', HUGYOURCOMPANY_API_URL: apiUrl },
      cwd: root,
      homedir: root,
      out: (m) => lines.push(m),
      errOut: (m) => errs.push(m),
    });

    assert.equal(code, 0, errs.join('\n'));
    assert.equal(receivedAuth, 'Bearer hyd_sk_person');
    assert.equal(receivedUrl, '/api/v1/agents/import/preview?organization_id=9');
    assert.ok(receivedBody.includes('.claude/agents/reviewer.md'));
    assert.ok(receivedBody.includes('.claude/CLAUDE.md'));
    assert.ok(lines.some((l) => l.includes('Found 2 item(s) to review (1 not imported).')));
    assert.ok(lines.some((l) => l.includes('https://app.hugyc.io/agents?import=tok_abc123')));

    // Also confirm direct uploadImportPreview surfaces server errors.
    server.removeAllListeners('request');
    server.on('request', (_req, res) => {
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'nothing_found', message: 'No Claude Code or Cursor configuration found' } }));
    });
    const cfg = config(['--source', join(root, '.claude')], {
      HUGYOURCOMPANY_API_KEY: 'hyd_sk_person',
      HUGYOURCOMPANY_API_URL: apiUrl,
    });
    await assert.rejects(
      () => uploadImportPreview(cfg, [{ path: '.claude/CLAUDE.md', data: Buffer.from('hi') }]),
      /No Claude Code or Cursor configuration found/
    );
    assert.ok(IMPORT_USAGE.includes('hugyourcompany-mcp import'));
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
