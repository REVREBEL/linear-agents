import test from 'node:test';
import assert from 'node:assert/strict';
import { compileNotebookLmScope } from '../bridge/server/mcp-relay/notebooklm-scope.mjs';
const a = '11111111-1111-4111-8111-111111111111';
const b = '22222222-2222-4222-8222-222222222222';
const n = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const m = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
test('scope grants exact tenant and notebook IDs only, with explicit conversation grants', () => {
  const policy = {version:1,tenants:{[a]:[{id:n,conversationIds:['c1']}],[b]:[{id:m,conversationIds:['c2']}]}};
  assert.deepEqual([...compileNotebookLmScope(policy,a)],[[n,new Set(['c1'])]]);
  assert.deepEqual([...compileNotebookLmScope(policy,b)],[[m,new Set(['c2'])]]);
  assert.equal(compileNotebookLmScope(policy,'unknown').size,0);
  policy.tenants[b].push({id:n,conversationIds:[]});
  assert.throws(()=>compileNotebookLmScope(policy,a),/INVALID_OR_SHARED/);
});
