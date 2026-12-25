import { createClient } from '@supabase/supabase-js';

// Server-side only: the service_role key bypasses RLS. Every route checks
// ownership or the claim token before calling these. Null-safe so a missing
// DB config renders an empty state instead of a 500.
export function dbFromEnv() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false } });
}

function must(rows, error, what) {
  if (error) throw new Error(what + ': ' + error.message);
  return rows;
}

// PostgREST caps every response at 1000 rows (the Supabase default), and
// a scan can hold 3000 targets and as many findings. A plain select
// silently returns the first 1000: findings vanish from the report, the
// health score is computed over a subset, and the target cap accounting
// undercounts. Every unbounded read pages with range() until a short
// page comes back. build() must return a fresh query per page, and the
// query needs a stable order (a unique tiebreak) or pages can overlap.
const PAGE_SIZE = 1000;
const IN_CHUNK = 500;

async function selectAll(build, what) {
  const rows = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await build().range(from, from + PAGE_SIZE - 1);
    const batch = must(data, error, what) || [];
    rows.push(...batch);
    if (batch.length < PAGE_SIZE) return rows;
  }
}

// An .in() list longer than the cap truncates the same way, and a long
// list also bloats the request URL. Chunk it; each chunk's response
// stays under the cap on its own.
async function selectInChunks(values, build, what) {
  const rows = [];
  for (let i = 0; i < values.length; i += IN_CHUNK) {
    const { data, error } = await build(values.slice(i, i + IN_CHUNK));
    rows.push(...(must(data, error, what) || []));
  }
  return rows;
}

export async function getScan(db, scanId) {
  const { data, error } = await db
    .from('scans')
    .select('id, site_id, status, stats, sites!left(seed_url, max_pages)')
    .eq('id', scanId)
    .single();
  const scan = must(data, error, 'getScan');
  // The seed URL lives on the site row; flatten it so the crawl loop
  // reads scan.seed_url whatever the caller is.
  scan.seed_url = (scan.sites && scan.sites.seed_url) || null;
  scan.max_pages = (scan.sites && scan.sites.max_pages) || 200;
  return scan;
}

// The scan page and the JSON API need the site's display fields and the
// owner for the owner/client mode split, in one query.
export async function getScanWithSite(db, scanId) {
  const { data, error } = await db
    .from('scans')
    .select(
      'id, site_id, status, claim_token, ip, stats, health_score, started_at, finished_at,' +
        ' sites!left(name, seed_url, owner_user_id, client_name, prepared_by)'
    )
    .eq('id', scanId)
    .single();
  const scan = must(data, error, 'getScanWithSite');
  scan.site = scan.sites || null;
  delete scan.sites;
  return scan;
}

export async function insertSite(db, row) {
  const { data, error } = await db.from('sites').insert(row).select('id').single();
  return must(data, error, 'insertSite');
}

export async function insertScan(db, row) {
  const { data, error } = await db.from('scans').insert(row).select('id, claim_token').single();
  return must(data, error, 'insertScan');
}

// Anonymous scans created from one IP since `since` (start of the UTC
// day). The signed-in quota counts the user's own sites instead.
export async function countAnonScansSince(db, ip, since) {
  const { count, error } = await db
    .from('scans')
    .select('id', { count: 'exact', head: true })
    .eq('ip', ip)
    .gte('started_at', since.toISOString());
  return must(count, error, 'countAnonScansSince');
}

export async function countSignedScansSince(db, userId, since) {
  const { count, error } = await db
    .from('scans')
    .select('id, sites!inner(owner_user_id)', { count: 'exact', head: true })
    .eq('sites.owner_user_id', userId)
    .gte('started_at', since.toISOString());
  return must(count, error, 'countSignedScansSince');
}

export async function listFindings(db, scanId) {
  return selectAll(
    () =>
      db
        .from('findings')
        .select('id, fingerprint, target_url, kind, reason, severity, impact_score, state, sources, checked_at')
        .eq('scan_id', scanId)
        .order('impact_score', { ascending: false })
        .order('id', { ascending: true }),
    'listFindings'
  );
}

export async function getFindingStates(db, scanId, ids) {
  return selectInChunks(
    ids,
    (chunk) => db.from('findings').select('id, state').eq('scan_id', scanId).in('id', chunk),
    'getFindingStates'
  );
}

export async function setFindingStates(db, scanId, ids, to) {
  // Chunked like the read: the update itself would apply to every row,
  // but the returned ids (the updated count) cap at 1000.
  let updated = 0;
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const { data, error } = await db
      .from('findings')
      .update({ state: to })
      .eq('scan_id', scanId)
      .in('id', ids.slice(i, i + IN_CHUNK))
      .select('id');
    updated += (must(data, error, 'setFindingStates') || []).length;
  }
  return updated;
}

// The latest finished scan of the same site, for before/after and the
// triage carryover. The current scan is excluded.
export async function getPreviousScan(db, siteId, scanId) {
  if (!siteId) return null;
  const { data, error } = await db
    .from('scans')
    .select('id')
    .eq('site_id', siteId)
    .eq('status', 'done')
    .neq('id', scanId)
    .order('started_at', { ascending: false })
    .limit(1);
  const rows = must(data, error, 'getPreviousScan') || [];
  return rows[0] || null;
}

// fingerprint -> triage state on the previous scan. The crawl loop seeds
// 'ignored' from this; 'fixed' regresses to 'open' by default.
export async function getTriageCarryover(db, scanId) {
  const { data: scan, error: scanError } = await db
    .from('scans')
    .select('site_id')
    .eq('id', scanId)
    .single();
  must(scan, scanError, 'getTriageCarryover');
  const prev = await getPreviousScan(db, scan.site_id, scanId);
  if (!prev) return new Map();
  const rows = await selectAll(
    () =>
      db
        .from('findings')
        .select('fingerprint, state')
        .eq('scan_id', prev.id)
        .order('fingerprint', { ascending: true }),
    'getTriageCarryover findings'
  );
  return new Map(rows.map((r) => [r.fingerprint, r.state]));
}

export async function claimTargets(db, scanId, limit) {
  const { data, error } = await db.rpc('claim_scan_targets', { p_scan_id: scanId, p_limit: limit });
  return must(data, error, 'claimTargets') || [];
}

export async function insertTargets(db, rows) {
  if (!rows.length) return;
  const { error } = await db
    .from('scan_targets')
    .upsert(rows, { onConflict: 'scan_id,normalized_url', ignoreDuplicates: true });
  must(null, error, 'insertTargets');
}

export async function insertEdges(db, rows) {
  if (!rows.length) return;
  const { error } = await db
    .from('scan_target_sources')
    .upsert(rows, { onConflict: 'target_id,source_target_id', ignoreDuplicates: true });
  must(null, error, 'insertEdges');
}

export async function insertFinding(db, row) {
  const { error } = await db.from('findings').insert(row);
  must(null, error, 'insertFinding');
}

// Every source page on the scanned site that contains this target, with the
// anchor text or alt captured at extraction time.
export async function getSources(db, targetId) {
  const rows = await selectAll(
    () =>
      db
        .from('scan_target_sources')
        .select('context, source:scan_targets!scan_target_sources_source_target_id_fkey(url, depth)')
        .eq('target_id', targetId)
        .order('source_target_id', { ascending: true }),
    'getSources'
  );
  return rows.map((r) => ({ url: r.source.url, depth: r.source.depth, context: r.context }));
}

export async function bumpStats(db, scanId, { pages = 0, targets = 0, broken = 0, unverifiable = 0 } = {}) {
  const { error } = await db.rpc('bump_scan_stats', {
    p_scan_id: scanId,
    p_pages: pages,
    p_targets: targets,
    p_broken: broken,
    p_unverifiable: unverifiable,
  });
  must(null, error, 'bumpStats');
}

export async function setScanDone(db, scanId, healthScore) {
  const { error } = await db
    .from('scans')
    .update({ status: 'done', health_score: healthScore, finished_at: new Date().toISOString() })
    .eq('id', scanId);
  must(null, error, 'setScanDone');
}

export async function setScanFailed(db, scanId, errorMsg) {
  // Merge the error into the existing stats instead of replacing them:
  // the scan page reads pages_crawled, broken_found and notices from
  // stats, and a failed scan that crawled 200 pages must still show
  // that progress instead of resetting to zero.
  const { data } = await db.from('scans').select('stats').eq('id', scanId).single();
  // A failed read falls back to empty stats (the update below still
  // throws on a real DB error, as before); the merge only preserves
  // progress when the row is there to read.
  const stats = (data && data.stats) || {};
  const { error } = await db
    .from('scans')
    .update({
      status: 'failed',
      finished_at: new Date().toISOString(),
      stats: { ...stats, error: String(errorMsg).slice(0, 500) },
    })
    .eq('id', scanId);
  must(null, error, 'setScanFailed');
}

export async function requeueTarget(db, targetId, notBefore) {
  const { error } = await db
    .from('scan_targets')
    .update({ status: 'pending', claimed_at: null, not_before: new Date(notBefore).toISOString() })
    .eq('id', targetId);
  must(null, error, 'requeueTarget');
}

// Hand claimed-but-unstarted targets back to pending at the end of a
// tick, so the next tick can claim them instead of waiting out the
// 10-minute in_progress lease. Guarded on in_progress so a target that
// finished in the meantime is never resurrected.
export async function releaseTargets(db, ids) {
  for (let i = 0; i < ids.length; i += IN_CHUNK) {
    const { error } = await db
      .from('scan_targets')
      .update({ status: 'pending', claimed_at: null })
      .eq('status', 'in_progress')
      .in('id', ids.slice(i, i + IN_CHUNK));
    must(null, error, 'releaseTargets');
  }
}

export async function markTargetDone(db, targetId, patch) {
  const { error } = await db
    .from('scan_targets')
    .update({ status: 'done', checked_at: new Date().toISOString(), ...patch })
    .eq('id', targetId);
  must(null, error, 'markTargetDone');
}

// Pending targets plus in_progress ones whose lease has not expired. The
// scan flips to done only when this is zero.
export async function countOpen(db, scanId) {
  const { count, error } = await db
    .from('scan_targets')
    .select('id', { count: 'exact', head: true })
    .eq('scan_id', scanId)
    .or('status.eq.pending,and(status.eq.in_progress,claimed_at.gt.' + new Date(Date.now() - 10 * 60 * 1000).toISOString() + ')');
  return must(count, error, 'countOpen');
}

export async function listFindingsForScore(db, scanId) {
  return selectAll(
    () =>
      db
        .from('findings')
        .select('impact_score, reason')
        .eq('scan_id', scanId)
        .order('id', { ascending: true }),
    'listFindingsForScore'
  );
}

// Cron sweep: reclaim targets whose tick died holding them (10 min lease),
// and fail scans with no tick progress for 24h.
export async function reclaimStaleTargets(db) {
  const { error } = await db
    .from('scan_targets')
    .update({ status: 'pending', claimed_at: null })
    .eq('status', 'in_progress')
    .lt('claimed_at', new Date(Date.now() - 10 * 60 * 1000).toISOString());
  must(null, error, 'reclaimStaleTargets');
}

export async function failStalledScans(db) {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { error } = await db
    .from('scans')
    .update({ status: 'failed', finished_at: new Date().toISOString() })
    .in('status', ['queued', 'crawling'])
    .lt('started_at', cutoff)
    .or('last_tick_at.is.null,last_tick_at.lt.' + cutoff);
  must(null, error, 'failStalledScans');
}

export async function getThrottleLedger(db, hosts) {
  if (!hosts.length) return new Map();
  const rows = await selectInChunks(
    hosts,
    (chunk) => db.from('host_throttle').select('host, last_hit_at').in('host', chunk),
    'getThrottleLedger'
  );
  return new Map(rows.map((r) => [r.host, new Date(r.last_hit_at).getTime()]));
}

export async function touchThrottle(db, host) {
  const { error } = await db
    .from('host_throttle')
    .upsert({ host, last_hit_at: new Date().toISOString() }, { onConflict: 'host' });
  must(null, error, 'touchThrottle');
}

export async function patchScan(db, scanId, patch) {
  const { error } = await db.from('scans').update(patch).eq('id', scanId);
  must(null, error, 'patchScan');
}

// Append a product notice (sitemap_fallback, cap_reached) to the scan's
// stats, for the scan page to render.
export async function addNotice(db, scanId, notice) {
  const { data, error } = await db.from('scans').select('stats').eq('id', scanId).single();
  const scan = must(data, error, 'addNotice');
  const notices = [...((scan.stats && scan.stats.notices) || [])];
  if (!notices.includes(notice)) notices.push(notice);
  await patchScan(db, scanId, { stats: { ...(scan.stats || {}), notices } });
}

export async function countTargets(db, scanId) {
  // Exact head counts, not returned rows: counting rows capped the total
  // at 1000, so the 3000-target ceiling never actually engaged.
  const count = async (kind) => {
    let q = db.from('scan_targets').select('id', { count: 'exact', head: true }).eq('scan_id', scanId);
    if (kind) q = q.eq('kind', kind);
    const { count, error } = await q;
    return must(count, error, 'countTargets');
  };
  const [total, pages] = await Promise.all([count(null), count('page')]);
  return { total, pages };
}

export async function getTargetIds(db, scanId, normalizedUrls) {
  if (!normalizedUrls.length) return new Map();
  const rows = await selectInChunks(
    normalizedUrls,
    (chunk) =>
      db.from('scan_targets').select('id, normalized_url').eq('scan_id', scanId).in('normalized_url', chunk),
    'getTargetIds'
  );
  return new Map(rows.map((r) => [r.normalized_url, r.id]));
}

// Finished scans of one site, oldest first, for the PDF health trend and
// the dashboard history. Health scores are null until a scan finishes.
export async function listScanHistory(db, siteId) {
  if (!siteId) return [];
  return selectAll(
    () =>
      db
        .from('scans')
        .select('id, status, health_score, started_at, finished_at')
        .eq('site_id', siteId)
        .order('started_at', { ascending: true })
        .order('id', { ascending: true }),
    'listScanHistory'
  );
}

// Sites dashboard + scheduling reads. Sites are few per user, so the
// history query below runs per site list, not per row.
export async function listSitesByOwner(db, userId) {
  return selectAll(
    () =>
      db
        .from('sites')
        .select('id, name, seed_url, client_name, prepared_by, schedule, created_at')
        .eq('owner_user_id', userId)
        .order('created_at', { ascending: false })
        .order('id', { ascending: true }),
    'listSitesByOwner'
  );
}

export async function listScansForSites(db, siteIds) {
  if (!siteIds.length) return [];
  // Chunked by site so the .in() list stays short; chunking breaks the
  // global newest-first order, so re-sort after merging. Callers read
  // the first scan per site as its latest, and a capped or misordered
  // list made the cron start duplicate scheduled scans.
  const rows = [];
  for (let i = 0; i < siteIds.length; i += IN_CHUNK) {
    const chunk = siteIds.slice(i, i + IN_CHUNK);
    rows.push(
      ...(await selectAll(
        () =>
          db
            .from('scans')
            .select('id, site_id, status, health_score, started_at, finished_at')
            .in('site_id', chunk)
            .order('started_at', { ascending: false })
            .order('id', { ascending: true }),
        'listScansForSites'
      ))
    );
  }
  rows.sort((a, b) => (a.started_at < b.started_at ? 1 : a.started_at > b.started_at ? -1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return rows;
}

export async function getSiteById(db, siteId) {
  const { data, error } = await db
    .from('sites')
    .select('id, name, seed_url, client_name, prepared_by, schedule, owner_user_id')
    .eq('id', siteId)
    .single();
  return must(data, error, 'getSiteById');
}

export async function updateSite(db, siteId, patch) {
  const { data, error } = await db.from('sites').update(patch).eq('id', siteId).select('id').single();
  return must(data, error, 'updateSite');
}

export async function getScanClaim(db, scanId) {
  const { data, error } = await db
    .from('scans')
    .select('id, site_id, claim_token')
    .eq('id', scanId)
    .single();
  if (error) return null;
  return data;
}

export async function setSiteOwner(db, siteId, userId) {
  const { error } = await db.from('sites').update({ owner_user_id: userId }).eq('id', siteId);
  must(null, error, 'setSiteOwner');
}

// Cron sweep reads: active scans oldest first, and every scheduled site.
export async function listActiveScans(db, limit = 20) {
  const { data, error } = await db
    .from('scans')
    .select('id, site_id, status, started_at')
    .in('status', ['queued', 'crawling'])
    .order('started_at', { ascending: true })
    .limit(limit);
  return must(data, error, 'listActiveScans') || [];
}

export async function listScheduledSites(db) {
  return selectAll(
    () =>
      db
        .from('sites')
        .select('id, name, seed_url, schedule, owner_user_id')
        .neq('schedule', 'none')
        .order('created_at', { ascending: true })
        .order('id', { ascending: true }),
    'listScheduledSites'
  );
}

// GitHub token storage goes through the 0002 RPCs so the plaintext
// token never passes through PostgREST. Reads return only the last 4.
export async function getGithubTokenLast4(db, userId) {
  const { data, error } = await db.from('github_tokens').select('token_last4').eq('user_id', userId).single();
  if (error) return null;
  return data ? data.token_last4 : null;
}

export async function storeGithubToken(db, userId, token, key, last4) {
  const { error } = await db.rpc('store_github_token', {
    p_user_id: userId,
    p_token: token,
    p_key: key,
    p_last4: last4,
  });
  must(null, error, 'storeGithubToken');
}

export async function readGithubToken(db, userId, key) {
  const { data, error } = await db.rpc('read_github_token', { p_user_id: userId, p_key: key });
  if (error) throw new Error('readGithubToken: ' + error.message);
  return data || null;
}
