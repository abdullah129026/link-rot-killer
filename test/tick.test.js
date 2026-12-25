import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seedScan, runTick } from '../lib/crawl/tick.js';

// In-memory fake of the db.js store interface: exercises the runner's
// orchestration (claim, dedupe, edges, findings, stats, done transition)
// without Postgres. The SQL itself is verified against live Supabase at
// deploy time.
function fakeStore() {
  const db = {
    scans: new Map(),
    targets: [],
    findings: [],
    edges: [],
    stats: {},
    nextId: 1,
  };
  const store = {
    async getScan(d, id) {
      return d.scans.get(id);
    },
    async insertTargets(d, rows) {
      for (const r of rows) {
        if (d.targets.some((t) => t.scan_id === r.scan_id && t.normalized_url === r.normalized_url)) continue;
        d.targets.push({ id: 't' + d.nextId++, checked_at: null, claimed_at: null, not_before: null, ...r });
      }
    },
    async patchScan(d, id, patch) {
      Object.assign(d.scans.get(id), patch);
    },
    async claimTargets(d, scanId, limit) {
      const now = new Date();
      const found = d.targets
        .filter(
          (t) =>
            t.scan_id === scanId &&
            t.status === 'pending' &&
            (!t.not_before || new Date(t.not_before) <= now)
        )
        .sort((a, b) => a.depth - b.depth)
        .slice(0, limit);
      for (const t of found) {
        t.status = 'in_progress';
        t.claimed_at = now.toISOString();
      }
      return found;
    },
    async countTargets(d, scanId) {
      const rows = d.targets.filter((t) => t.scan_id === scanId);
      return { total: rows.length, pages: rows.filter((r) => r.kind === 'page').length };
    },
    async getTargetIds(d, scanId, urls) {
      const m = new Map();
      for (const t of d.targets) {
        if (t.scan_id === scanId && urls.includes(t.normalized_url)) m.set(t.normalized_url, t.id);
      }
      return m;
    },
    async insertEdges(d, rows) {
      for (const r of rows) {
        if (d.edges.some((e) => e.target_id === r.target_id && e.source_target_id === r.source_target_id)) continue;
        d.edges.push(r);
      }
    },
    async getSources(d, targetId) {
      return d.edges
        .filter((e) => e.target_id === targetId)
        .map((e) => {
          const s = d.targets.find((t) => t.id === e.source_target_id);
          return { url: s.url, depth: s.depth, context: e.context };
        });
    },
    async insertFinding(d, row) {
      d.findings.push(row);
    },
    async markTargetDone(d, id, patch) {
      Object.assign(d.targets.find((t) => t.id === id), { status: 'done' }, patch);
    },
    async requeueTarget(d, id, notBefore) {
      Object.assign(d.targets.find((t) => t.id === id), {
        status: 'pending',
        claimed_at: null,
        not_before: new Date(notBefore).toISOString(),
      });
    },
    async bumpStats(d, scanId, deltas) {
      const s = (d.stats[scanId] = d.stats[scanId] || { pages: 0, targets: 0, broken: 0, unverifiable: 0 });
      for (const k of Object.keys(deltas)) s[k] += deltas[k];
    },
    async addNotice(d, scanId, notice) {
      const s = d.scans.get(scanId);
      s.stats.notices = [...(s.stats.notices || [])];
      if (!s.stats.notices.includes(notice)) s.stats.notices.push(notice);
    },
    async countOpen(d, scanId) {
      const lease = Date.now() - 10 * 60 * 1000;
      return d.targets.filter(
        (t) =>
          t.scan_id === scanId &&
          (t.status === 'pending' || (t.status === 'in_progress' && new Date(t.claimed_at).getTime() > lease))
      ).length;
    },
    async listFindingsForScore(d, scanId) {
      return d.findings.filter((f) => f.scan_id === scanId);
    },
    // Triage carryover: fingerprint -> state from the previous finished
    // scan of the same site. The fake mirrors the real rule: ignored
    // carries over, everything else starts open.
    async getTriageCarryover(d, scanId) {
      const scan = d.scans.get(scanId);
      if (!scan || !scan.site_id) return new Map();
      const prev = [...d.scans.values()]
        .filter((s) => s.site_id === scan.site_id && s.status === 'done' && s.id !== scanId)
        .sort((a, b) => new Date(b.started_at) - new Date(a.started_at))[0];
      if (!prev) return new Map();
      return new Map(d.findings.filter((f) => f.scan_id === prev.id).map((f) => [f.fingerprint, f.state]));
    },
    async setScanDone(d, scanId, health) {
      Object.assign(d.scans.get(scanId), { status: 'done', health_score: health });
    },
    async touchThrottle() {},
    async releaseTargets(d, ids) {
      for (const t of d.targets) {
        if (ids.includes(t.id) && t.status === 'in_progress') {
          t.status = 'pending';
          t.claimed_at = null;
        }
      }
    },
    async getThrottleLedger(d, hosts) {
      d.throttleReads = hosts;
      return new Map(hosts.map((h) => [h, Date.now()]));
    },
  };
  return { db, store };
}

function seedDb(db, overrides = {}) {
  db.scans.set('s1', {
    id: 's1',
    site_id: null,
    status: 'queued',
    seed_url: 'https://example.com/sitemap.xml',
    stats: {},
    max_pages: 200,
    ...overrides,
  });
}

const htmlHeaders = () => new Headers({ 'content-type': 'text/html' });

test('seedScan inserts sitemap pages without the fallback notice', async () => {
  const { db, store } = fakeStore();
  seedDb(db);
  const fetchPage = async () => ({ status: 200, body: '<urlset><url><loc>https://example.com/a</loc></url><url><loc>https://example.com/b</loc></url></urlset>' });
  const r = await seedScan({ db, store, fetchPage }, 's1');
  assert.equal(r.seeded, 2);
  assert.deepEqual(r.notices, []);
  assert.equal(db.scans.get('s1').status, 'crawling');
  assert.ok(db.targets.every((t) => t.kind === 'page' && t.depth === 0));
});

test('seedScan falls back to homepage discovery with the notice', async () => {
  const { db, store } = fakeStore();
  seedDb(db);
  const fetchPage = async () => ({ status: 200, body: '<html>not a sitemap</html>' });
  const r = await seedScan({ db, store, fetchPage }, 's1');
  assert.equal(r.seeded, 1);
  assert.deepEqual(r.notices, ['sitemap_fallback']);
  assert.equal(db.targets[0].url, 'https://example.com/sitemap.xml');
});

test('runTick crawls a page, queues discoveries, writes findings with edges', async () => {
  const { db, store } = fakeStore();
  seedDb(db, { status: 'crawling', seed_url: 'https://example.com/' });
  db.targets.push({
    id: 't0', scan_id: 's1', url: 'https://example.com/', normalized_url: 'https://example.com/',
    kind: 'page', depth: 0, host: 'example.com', status: 'pending', claimed_at: null, not_before: null,
  });
  const fetchPage = async () => ({
    status: 200,
    headers: htmlHeaders(),
    body: '<a href="/dead">dead page</a><a href="https://other.com/x">out</a><img data-src="/i.png" alt="pic">',
    finalUrl: 'https://example.com/',
    error: null,
  });
  const check = async ({ url }) =>
    url.includes('other.com')
      ? { verdict: 'broken', reason: 'http_4xx', statusCode: 404 }
      : url.endsWith('/i.png')
        ? { verdict: 'ok', statusCode: 200 }
        : { verdict: 'broken', reason: 'http_4xx', statusCode: 404 };
  // the dead internal page itself 404s when crawled
  const pageFetch = async (url) => {
    if (url === 'https://example.com/dead') return { status: 404, headers: htmlHeaders(), error: null };
    return fetchPage(url);
  };
  let r = await runTick({ db, store, fetchPage: pageFetch, check, budgetMs: 60000 }, 's1');
  assert.equal(r.ticked, true);
  assert.equal(r.done, false); // the /dead page target is still pending
  // discoveries: /dead (page), other.com/x (link), /i.png (image)
  const kinds = db.targets.map((t) => t.kind).sort();
  assert.deepEqual(kinds, ['image', 'link', 'page', 'page']);

  r = await runTick({ db, store, fetchPage: pageFetch, check, budgetMs: 60000 }, 's1');
  assert.equal(r.done, true);
  // the external broken link got a finding with the anchor as context
  const ext = db.findings.find((f) => f.target_url === 'https://other.com/x');
  assert.ok(ext);
  assert.equal(ext.reason, 'http_4xx');
  assert.equal(ext.severity, 'warning'); // outbound base 20, one inlink
  assert.deepEqual(ext.sources, [{ url: 'https://example.com/', context: 'out' }]);
  const deadFinding = db.findings.find((f) => f.target_url === 'https://example.com/dead');
  assert.ok(deadFinding);
  assert.equal(deadFinding.severity, 'error'); // broken internal base 40
  assert.equal(db.scans.get('s1').status, 'done');
  assert.ok(db.scans.get('s1').health_score < 100);
  assert.equal(db.stats.s1.pages, 2);
  assert.equal(db.stats.s1.targets, 2);
  assert.equal(db.stats.s1.broken, 2);
});

test('dedupe: the same url from two pages becomes one target with two edges', async () => {
  const { db, store } = fakeStore();
  seedDb(db, { status: 'crawling', seed_url: 'https://example.com/' });
  for (const p of ['/a', '/b']) {
    db.targets.push({
      id: 't' + p, scan_id: 's1', url: 'https://example.com' + p, normalized_url: 'https://example.com' + p,
      kind: 'page', depth: 0, host: 'example.com', status: 'pending', claimed_at: null, not_before: null,
    });
  }
  const fetchPage = async () => ({
    status: 200, headers: htmlHeaders(), body: '<a href="https://other.com/x">x</a>', finalUrl: 'https://example.com/', error: null,
  });
  const check = async () => ({ verdict: 'ok', statusCode: 200 });
  await runTick({ db, store, fetchPage, check, budgetMs: 60000, claimLimit: 10 }, 's1');
  const ext = db.targets.filter((t) => t.normalized_url === 'https://other.com/x');
  assert.equal(ext.length, 1);
  assert.equal(db.edges.filter((e) => e.target_id === ext[0].id).length, 2);
});

test('429 requeues the target instead of counting it', async () => {
  const { db, store } = fakeStore();
  seedDb(db, { status: 'crawling', seed_url: 'https://example.com/' });
  db.targets.push({
    id: 't0', scan_id: 's1', url: 'https://other.com/x', normalized_url: 'https://other.com/x',
    kind: 'link', depth: 1, host: 'other.com', status: 'pending', claimed_at: null, not_before: null,
  });
  const check = async () => ({ verdict: 'requeue', notBefore: Date.now() + 60000 });
  const r = await runTick({ db, store, check, budgetMs: 60000 }, 's1');
  assert.equal(r.done, false);
  const t = db.targets[0];
  assert.equal(t.status, 'pending');
  assert.ok(t.not_before);
  assert.equal(db.findings.length, 0);
  assert.equal(db.stats.s1.targets, 0);
});

test('max_pages trims page discovery', async () => {
  const { db, store } = fakeStore();
  seedDb(db, { status: 'crawling', seed_url: 'https://example.com/', max_pages: 1 });
  db.targets.push({
    id: 't0', scan_id: 's1', url: 'https://example.com/', normalized_url: 'https://example.com/',
    kind: 'page', depth: 0, host: 'example.com', status: 'pending', claimed_at: null, not_before: null,
  });
  const fetchPage = async () => ({
    status: 200, headers: htmlHeaders(),
    body: '<a href="/a">a</a><a href="/b">b</a>', finalUrl: 'https://example.com/', error: null,
  });
  const check = async () => ({ verdict: 'ok', statusCode: 200 });
  await runTick({ db, store, fetchPage, check, budgetMs: 60000 }, 's1');
  assert.equal(db.targets.filter((t) => t.kind === 'page').length, 1);
  assert.ok(db.scans.get('s1').stats.notices.includes('cap_reached'));
});

test('triage carryover: ignored findings from the previous scan stay ignored', async () => {
  const { db, store } = fakeStore();
  db.scans.set('sp', {
    id: 'sp', site_id: 'site1', status: 'done', seed_url: 'https://example.com/',
    stats: {}, max_pages: 200, started_at: '2026-10-23T00:00:00Z',
  });
  db.scans.set('s1', {
    id: 's1', site_id: 'site1', status: 'crawling', seed_url: 'https://example.com/',
    stats: {}, max_pages: 200, started_at: '2026-10-24T00:00:00Z',
  });
  db.targets.push({
    id: 't0', scan_id: 's1', url: 'https://example.com/', normalized_url: 'https://example.com/',
    kind: 'page', depth: 0, host: 'example.com', status: 'pending', claimed_at: null, not_before: null,
  });
  // The previous scan ignored this exact finding (site1, normalized url,
  // kind link, reason http_4xx). A fixed one would regress to open.
  db.findings.push({
    scan_id: 'sp', fingerprint: 'site1|https://example.com/dead|link|http_4xx',
    target_url: 'https://example.com/dead', kind: 'link', reason: 'http_4xx',
    severity: 'error', impact_score: 40, state: 'ignored', sources: [],
  });
  const fetchPage = async (url) => {
    if (url === 'https://example.com/dead') return { status: 404, headers: htmlHeaders(), error: null };
    return { status: 200, headers: htmlHeaders(), body: '<a href="/dead">dead page</a>', finalUrl: url, error: null };
  };
  const check = async () => ({ verdict: 'ok', statusCode: 200 });
  let r = await runTick({ db, store, fetchPage, check, budgetMs: 60000 }, 's1');
  assert.equal(r.ticked, true);
  r = await runTick({ db, store, fetchPage, check, budgetMs: 60000 }, 's1');
  assert.equal(r.done, true);
  const f = db.findings.find((x) => x.scan_id === 's1' && x.target_url === 'https://example.com/dead');
  assert.ok(f, 'the reappearing finding was written');
  assert.equal(f.state, 'ignored');
});

test('max_pages caps pages queued from one link-heavy page', async () => {
  const { db, store } = fakeStore();
  seedDb(db, { status: 'crawling', seed_url: 'https://example.com/', max_pages: 3 });
  db.targets.push({
    id: 't0', scan_id: 's1', url: 'https://example.com/', normalized_url: 'https://example.com/',
    kind: 'page', depth: 0, host: 'example.com', status: 'pending', claimed_at: null, not_before: null,
  });
  const links = Array.from({ length: 10 }, (_, i) => `<a href="/p${i}">p${i}</a>`).join('');
  const fetchPage = async () => ({
    status: 200, headers: htmlHeaders(), body: links, finalUrl: 'https://example.com/', error: null,
  });
  const check = async () => ({ verdict: 'ok', statusCode: 200 });
  await runTick({ db, store, fetchPage, check, budgetMs: 60000 }, 's1');
  assert.equal(db.targets.filter((t) => t.kind === 'page').length, 3);
  assert.ok(db.scans.get('s1').stats.notices.includes('cap_reached'));
});

test('max_pages holds when two host groups discover pages in parallel', async () => {
  const { db, store } = fakeStore();
  seedDb(db, { status: 'crawling', seed_url: 'https://example.com/', max_pages: 5 });
  for (const host of ['example.com', 'www.example.com']) {
    db.targets.push({
      id: 't-' + host, scan_id: 's1', url: 'https://' + host + '/', normalized_url: 'https://' + host + '/',
      kind: 'page', depth: 0, host, status: 'pending', claimed_at: null, not_before: null,
    });
  }
  const fetchPage = async (url) => {
    const host = new URL(url).hostname;
    const links = Array.from({ length: 10 }, (_, i) => `<a href="https://${host}/p${i}">p${i}</a>`).join('');
    return { status: 200, headers: htmlHeaders(), body: links, finalUrl: url, error: null };
  };
  const check = async () => ({ verdict: 'ok', statusCode: 200 });
  await runTick({ db, store, fetchPage, check, budgetMs: 60000 }, 's1');
  assert.ok(db.targets.filter((t) => t.kind === 'page').length <= 5);
});

test('targets the tick budget never reaches go back to pending', async () => {
  const { db, store } = fakeStore();
  seedDb(db, { status: 'crawling', seed_url: 'https://example.com/' });
  for (let i = 0; i < 3; i++) {
    db.targets.push({
      id: 't' + i, scan_id: 's1', url: 'https://other.com/' + i, normalized_url: 'https://other.com/' + i,
      kind: 'link', depth: 1, host: 'other.com', status: 'pending', claimed_at: null, not_before: null,
    });
  }
  let calls = 0;
  const now = () => (calls++ === 0 ? 0 : 10000);
  const check = async () => ({ verdict: 'ok', statusCode: 200 });
  const r = await runTick({ db, store, check, now, budgetMs: 7000 }, 's1');
  assert.equal(r.done, false);
  assert.ok(db.targets.every((t) => t.status === 'pending' && t.claimed_at === null));
});


test('checks share one politeness fetcher and the throttle ledger is read', async () => {
  const { db, store } = fakeStore();
  seedDb(db, { status: 'crawling', seed_url: 'https://example.com/' });
  for (let i = 0; i < 2; i++) {
    db.targets.push({
      id: 't' + i, scan_id: 's1', url: 'https://other.com/' + i, normalized_url: 'https://other.com/' + i,
      kind: 'link', depth: 1, host: 'other.com', status: 'pending', claimed_at: null, not_before: null,
    });
  }
  const seen = [];
  const check = async ({ url }, opts) => {
    seen.push(opts && opts.fetchPage);
    return { verdict: 'ok', statusCode: 200 };
  };
  await runTick({ db, store, check, budgetMs: 60000 }, 's1');
  assert.equal(seen.length, 2);
  assert.equal(typeof seen[0], 'function');
  assert.equal(seen[0], seen[1]);
  assert.deepEqual(db.throttleReads, ['other.com']);
});
