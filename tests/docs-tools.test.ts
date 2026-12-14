import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateDocs, readDocFiles, registry, scopesSection, toolsSection } from '../scripts/docs-tools.js';

const stale = 'is stale: run `npm run docs:tools` in mcp-server/ and commit the result';

test('README.md and SKILL.md match what npm run docs:tools writes', () => {
  const files = readDocFiles();
  const next = generateDocs(files);
  assert.ok(next.readme === files.readme, `README.md ${stale}`);
  assert.ok(next.skill === files.skill, `skills/hugyourcompany/SKILL.md ${stale}`);
});

test('every registered tool is listed and every required scope has a legend entry', () => {
  const tools = toolsSection(registry);
  const scopes = scopesSection(registry);
  for (const { name } of registry.tools) {
    assert.ok(tools.includes(`| \`${name}\` |`), `${name} missing from Available tools`);
    assert.ok(scopes.includes(`\`${name}\``), `${name} missing from Scopes per tool`);
  }
  for (const scope of new Set(Object.values(registry.requirements).flat())) {
    assert.ok(scopes.includes(`| \`${scope}\` |`), `${scope} missing from the scope legend`);
  }
});

test('a tool no group fits and a scope with no legend entry both fail loudly', () => {
  const stray = { ...registry, tools: [{ name: 'stray', description: 'x' }], requirements: { stray: ['nobody:knows'] } };
  assert.throws(() => toolsSection(stray), /no group/);
  assert.throws(() => scopesSection({ ...registry, requirements: { search_docs: ['nobody:knows'] } }), /SCOPE_LEGEND/);
});
