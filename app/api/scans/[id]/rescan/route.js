import { countAnonScansSince, countSignedScansSince, insertScan } from '@/lib/db.js';
import { randomClaimToken, claimCookieName, originOk, checkScanQuota, clientIp } from '@/lib/scan.js';
import { json, loadScan, forbidIfNotOwner, sessionUserId } from '../../_shared.js';

// Re-scan: a new scan row on the same site, so fingerprints match the
// previous scan (triage carryover) and before/after has something to
// compare against. The new scan gets its own claim cookie. The daily
// quota applies here exactly as on create-scan, and the client IP is
// recorded on anonymous re-scans so they count toward it.
export async function POST(req, { params }) {
  const { id } = await params;
  const loaded = await loadScan(id);
  if (loaded.response) return loaded.response;
  const { db, scan } = loaded;

  const forbidden = await forbidIfNotOwner(req, scan);
  if (forbidden) return forbidden;
  if (!originOk(req)) return json({ error: 'Bad origin' }, 403);
  if (!scan.site_id) return json({ error: 'This scan has no site to re-scan' }, 400);

  const userId = await sessionUserId();
  const ip = clientIp(req.headers);
  const blocked = await checkScanQuota(
    {
      countSigned: (ownerId, since) => countSignedScansSince(db, ownerId, since),
      countAnon: (addr, since) => countAnonScansSince(db, addr, since),
    },
    { userId, ip }
  );
  if (blocked) return json(blocked, 429);

  const claimToken = randomClaimToken();
  const created = await insertScan(db, { site_id: scan.site_id, claim_token: claimToken, ip: userId ? null : ip });
  const res = json({ id: created.id }, 201);
  res.cookies.set(claimCookieName(created.id), claimToken, {
    httpOnly: true,
    sameSite: 'strict',
    path: '/',
    maxAge: 60 * 60 * 24 * 30,
    secure: process.env.NODE_ENV === 'production',
  });
  return res;
}
