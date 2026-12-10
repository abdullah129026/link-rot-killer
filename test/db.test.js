import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setScanFailed } from '../lib/db.js';

// Minimal supabase-js query-builder stub: records the update patch and
// answers the stats read with the given row.
function stubDb({ stats }) {
  const calls = [];
  const chain = {
    select: (...a) => (calls.push(['select', ...a]), chain),
    eq: (c, v) => (calls.push(['eq', c, v]), chain),
    update: (patch) => (calls.push(['update', patch]), chain),
    async single() {
      calls.push(['single']);
      return { data: { stats }, error: null };
    },
    then(resolve) {
      return Promise.resolve({ data: null, error: null }).then(resolve);
    },
  };
  return {
    calls,
    from(table) {
      calls.push(['from', table]);
      return chain;
    },
  };
}

function updatePatch(db) {
  const call = db.calls.find((c) => c[0] === 'update');
  return call[1];
}

test('setScanFailed keeps the crawled stats and adds the error', async () => {
  const db = stubDb({
    stats: { pages_crawled: 12, targets_checked: 40, broken_found: 3, notices: ['sitemap_fallback'] },
  });
  await setScanFailed(db, 'scan-1', 'tick died');
  const patch = updatePatch(db);
  assert.equal(patch.status, 'failed');
  assert.ok(patch.finished_at);
  assert.deepEqual(patch.stats, {
    pages_crawled: 12,
    targets_checked: 40,
    broken_found: 3,
    notices: ['sitemap_fallback'],
    error: 'tick died',
  });
});

test('setScanFailed with no prior stats stores just the error', async () => {
  const db = stubDb({ stats: null });
  await setScanFailed(db, 'scan-1', 'boom');
  assert.deepEqual(updatePatch(db).stats, { error: 'boom' });
});

test('setScanFailed truncates a long error message', async () => {
  const db = stubDb({ stats: {} });
  await setScanFailed(db, 'scan-1', 'x'.repeat(600));
  assert.equal(updatePatch(db).stats.error.length, 500);
});
