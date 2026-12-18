import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setScanFailed, listFindings, listFindingsForScore, countTargets, getFindingStates, setFindingStates, getTargetIds, listScansForSites } from '../lib/db.js';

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

// PostgREST caps every response at 1000 rows by default. This stub does
// the same, so a query that forgets to page comes back short here the
// way it would against Supabase.
function cappedDb(tables) {
  return {
    from(table) {
      let rows = [...(tables[table] || [])];
      let range = null;
      let head = false;
      let patch = null;
      const orders = [];
      const chain = {
        select(cols, opts) {
          if (opts && opts.head) head = true;
          return chain;
        },
        eq(col, val) {
          rows = rows.filter((r) => r[col] === val);
          return chain;
        },
        in(col, vals) {
          const set = new Set(vals);
          rows = rows.filter((r) => set.has(r[col]));
          return chain;
        },
        order(col, opts = {}) {
          orders.push([col, opts.ascending !== false]);
          return chain;
        },
        range(from, to) {
          range = [from, to];
          return chain;
        },
        update(p) {
          patch = p;
          return chain;
        },
        then(resolve) {
          const out = [...rows];
          for (const [col, asc] of [...orders].reverse()) {
            out.sort((a, b) => (a[col] < b[col] ? -1 : a[col] > b[col] ? 1 : 0) * (asc ? 1 : -1));
          }
          if (patch) {
            out.forEach((r) => Object.assign(r, patch));
            return Promise.resolve({ data: out.slice(0, 1000), error: null }).then(resolve);
          }
          if (head) return Promise.resolve({ data: null, count: out.length, error: null }).then(resolve);
          const sliced = range ? out.slice(range[0], range[1] + 1) : out;
          return Promise.resolve({ data: sliced.slice(0, 1000), error: null }).then(resolve);
        },
      };
      return chain;
    },
  };
}

function manyFindings(n) {
  return Array.from({ length: n }, (_, i) => ({
    id: 'f-' + String(i).padStart(4, '0'),
    scan_id: 'scan-1',
    fingerprint: 'fp-' + i,
    impact_score: n - i,
    reason: 'http_4xx',
    state: 'open',
  }));
}

test('listFindings pages past the 1000-row API cap', async () => {
  const db = cappedDb({ findings: manyFindings(2500) });
  const rows = await listFindings(db, 'scan-1');
  assert.equal(rows.length, 2500);
  assert.equal(rows[0].id, 'f-0000');
  assert.equal(rows[2499].id, 'f-2499');
});

test('listFindingsForScore pages past the cap so health uses every finding', async () => {
  const db = cappedDb({ findings: manyFindings(2500) });
  const rows = await listFindingsForScore(db, 'scan-1');
  assert.equal(rows.length, 2500);
});

test('countTargets counts past the cap instead of counting returned rows', async () => {
  const targets = Array.from({ length: 2500 }, (_, i) => ({
    id: 't-' + i,
    scan_id: 'scan-1',
    kind: i < 1200 ? 'page' : 'link',
  }));
  targets.push({ id: 'other', scan_id: 'scan-2', kind: 'page' });
  const db = cappedDb({ scan_targets: targets });
  assert.deepEqual(await countTargets(db, 'scan-1'), { total: 2500, pages: 1200 });
});

test('bulk triage reads and writes chunk past the cap', async () => {
  const findings = manyFindings(1500);
  const db = cappedDb({ findings });
  const ids = findings.map((f) => f.id);
  assert.equal((await getFindingStates(db, 'scan-1', ids)).length, 1500);
  assert.equal(await setFindingStates(db, 'scan-1', ids, 'ignored'), 1500);
  assert.ok(findings.every((f) => f.state === 'ignored'));
});

test('getTargetIds chunks a page with more than 1000 candidate urls', async () => {
  const targets = Array.from({ length: 1500 }, (_, i) => ({
    id: 't-' + i,
    scan_id: 'scan-1',
    normalized_url: 'https://example.com/' + i,
  }));
  const db = cappedDb({ scan_targets: targets });
  const ids = await getTargetIds(db, 'scan-1', targets.map((t) => t.normalized_url));
  assert.equal(ids.size, 1500);
  assert.equal(ids.get('https://example.com/1499'), 't-1499');
});

test('listScansForSites pages past the cap, newest first', async () => {
  const scans = Array.from({ length: 1500 }, (_, i) => ({
    id: 's-' + String(i).padStart(4, '0'),
    site_id: i % 2 ? 'site-a' : 'site-b',
    started_at: new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString(),
  }));
  const db = cappedDb({ scans });
  const rows = await listScansForSites(db, ['site-a', 'site-b']);
  assert.equal(rows.length, 1500);
  assert.equal(rows[0].id, 's-1499');
  assert.equal(rows[1499].id, 's-0000');
});
