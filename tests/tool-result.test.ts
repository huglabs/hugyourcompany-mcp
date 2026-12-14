import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toToolResult } from '../src/utils/content-filter.js';

test('object result carries text and structuredContent', () => {
  const value = { id: 1, title: 'Task', nested: { done: false } };
  const result = toToolResult(value);
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, 'text');
  assert.deepEqual(JSON.parse(result.content[0].text), value);
  assert.deepEqual(result.structuredContent, value);
  assert.equal(result.isError, undefined);
});

test('array result is wrapped as {result}', () => {
  const result = toToolResult([{ id: 1 }, { id: 2 }]);
  assert.deepEqual(result.structuredContent, { result: [{ id: 1 }, { id: 2 }] });
  assert.deepEqual(JSON.parse(result.content[0].text), [{ id: 1 }, { id: 2 }]);
});

test('primitive results are wrapped as {result}', () => {
  assert.deepEqual(toToolResult('hello').structuredContent, { result: 'hello' });
  assert.deepEqual(toToolResult(42).structuredContent, { result: 42 });
  assert.deepEqual(toToolResult(null).structuredContent, { result: null });
});

test('structuredContent is redacted like the text', () => {
  const value = { note: 'use hyd_sk_abcdef123456 now', raw_content: 'drop me', list: ['password=hunter2'] };
  const obj = toToolResult(value);
  assert.doesNotMatch(obj.content[0].text, /hyd_sk_abcdef123456|hunter2|drop me/);
  assert.doesNotMatch(JSON.stringify(obj.structuredContent), /hyd_sk_abcdef123456|hunter2|drop me/);
  assert.deepEqual(obj.structuredContent, JSON.parse(obj.content[0].text));

  const arr = toToolResult(['hyd_sk_abcdef123456']);
  assert.doesNotMatch(JSON.stringify(arr.structuredContent), /hyd_sk_abcdef123456/);
  assert.match(JSON.stringify(arr.structuredContent), /\[REDACTED\]/);
});

test('undefined result still yields a text block without throwing', () => {
  const result = toToolResult(undefined);
  assert.equal(result.content[0].type, 'text');
  assert.equal(result.structuredContent, undefined);
});
