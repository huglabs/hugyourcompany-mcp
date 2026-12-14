import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertUnsafeConfirmAllowed } from '../src/utils/unsafe-confirm.js';

const unsafe = 'true';

test('bypass is allowed only for development and test', () => {
  for (const NODE_ENV of ['development', 'test']) {
    const r = assertUnsafeConfirmAllowed({ MCP_UNSAFE_MODEL_CONFIRM: unsafe, NODE_ENV });
    assert.equal(r.enabled, true);
    assert.equal(r.error, undefined);
  }
});

test('bypass is refused for production, unset, empty and unknown NODE_ENV', () => {
  for (const NODE_ENV of ['production', undefined, '', 'staging']) {
    const r = assertUnsafeConfirmAllowed({ MCP_UNSAFE_MODEL_CONFIRM: unsafe, NODE_ENV });
    assert.equal(r.enabled, false);
    assert.ok(r.error);
  }
});

test('nothing happens when the flag is not set', () => {
  for (const NODE_ENV of ['production', undefined, 'development']) {
    assert.deepEqual(assertUnsafeConfirmAllowed({ NODE_ENV }), { enabled: false });
    assert.deepEqual(assertUnsafeConfirmAllowed({ NODE_ENV, MCP_UNSAFE_MODEL_CONFIRM: 'false' }), { enabled: false });
  }
});
