import dns from 'node:dns/promises';

// SSRF guard (non-negotiable): after DNS resolution, refuse every address
// that is not globally routable. Runs before every fetch and is re-run on
// every redirect hop, because a redirect can bounce to a private address.
// "Not private" is not enough: an attacker who controls DNS can answer
// with a CGNAT address (cloud metadata lives at 100.100.100.200), a
// hex-form ipv4-mapped ipv6 (::ffff:7f00:1 is 127.0.0.1), or a NAT64 /
// 6to4 / Teredo wrapper around a private ipv4, and the fetcher would
// happily connect. So addresses are parsed to numbers first and checked
// against the IANA special-purpose ranges, wrappers included.
export function isPrivateIp(ip) {
  if (typeof ip !== 'string') return true;
  if (ip.includes(':')) {
    const g = parseIp6(ip.toLowerCase());
    return g ? isPrivateIp6(g) : true;
  }
  const o = parseIp4(ip);
  return o ? isPrivateIp4(o) : true;
}

function parseIp4(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const o = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : NaN));
  return o.some((n) => !(n >= 0 && n <= 255)) ? null : o;
}

function isPrivateIp4(o) {
  return (
    o[0] === 0 || // "this host" /8
    o[0] === 10 || // private
    (o[0] === 100 && o[1] >= 64 && o[1] <= 127) || // CGNAT shared space
    o[0] === 127 || // loopback
    (o[0] === 169 && o[1] === 254) || // link-local, cloud metadata
    (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || // private
    (o[0] === 192 && o[1] === 0 && (o[2] === 0 || o[2] === 2)) || // NAT64/DNS64 + TEST-NET-1
    (o[0] === 192 && o[1] === 88 && o[2] === 99) || // deprecated 6to4 relay
    (o[0] === 192 && o[1] === 168) || // private
    (o[0] === 198 && (o[1] === 18 || o[1] === 19)) || // benchmarking
    (o[0] === 198 && o[1] === 51 && o[2] === 100) || // TEST-NET-2
    (o[0] === 203 && o[1] === 0 && o[2] === 113) || // TEST-NET-3
    o[0] >= 224 // multicast + reserved + broadcast
  );
}

// Parse to 8 16-bit groups, or null. Handles "::" compression, an
// embedded dotted ipv4 tail, and a zone id (fe80::1%eth0).
function parseIp6(ip) {
  let s = ip.split('%')[0];
  if (s.includes('.')) {
    const cut = s.lastIndexOf(':');
    const o = cut >= 0 ? parseIp4(s.slice(cut + 1)) : null;
    if (!o) return null;
    const hi = ((o[0] << 8) | o[1]).toString(16);
    const lo = ((o[2] << 8) | o[3]).toString(16);
    s = s.slice(0, cut + 1) + hi + ':' + lo;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parse = (part) =>
    part === '' ? [] : part.split(':').map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN));
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  if ([...head, ...tail].some(Number.isNaN)) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  if (head.length + tail.length > 7) return null;
  return [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail];
}

function embeddedIp4(hi, lo) {
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
}

function isPrivateIp6(g) {
  const zero = (from, to) => g.slice(from, to).every((x) => x === 0);
  // ::/96 (unspecified, loopback, ipv4-compatible) is never a target.
  // ::ffff:0:0/96 (ipv4-mapped, dotted or hex): judge the embedded ipv4.
  if (zero(0, 6)) return true;
  if (zero(0, 5) && g[5] === 0xffff) return isPrivateIp4(embeddedIp4(g[6], g[7]));
  // NAT64 well-known prefix embeds the ipv4 in the last 32 bits;
  // the local-use prefix embeds it in a form we do not trust, refuse all.
  if (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6)) return isPrivateIp4(embeddedIp4(g[6], g[7]));
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return true;
  if (g[0] === 0x2002) return isPrivateIp4(embeddedIp4(g[1], g[2])); // 6to4
  if (g[0] === 0x2001 && g[1] === 0) return true; // Teredo
  if (g[0] === 0x2001 && g[1] === 0xdb8) return true; // documentation
  if (g[0] === 0x2001 && g[1] === 2 && g[2] === 0) return true; // benchmarking
  if (g[0] === 0x2001 && ((g[1] & 0xfff0) === 0x10 || (g[1] & 0xfff0) === 0x20)) return true; // ORCHID
  if (g[0] === 0x100 && zero(1, 4)) return true; // discard-only 100::/64
  if (g[0] === 0x5f00) return true; // SRv6 segment ids
  return (
    (g[0] & 0xfe00) === 0xfc00 || // fc00::/7 unique-local
    (g[0] & 0xffc0) === 0xfe80 || // fe80::/10 link-local
    (g[0] & 0xffc0) === 0xfec0 || // fec0::/10 site-local (deprecated)
    (g[0] & 0xff00) === 0xff00 // ff00::/8 multicast
  );
}

export class SsrfError extends Error {}

export async function assertPublicUrl(url) {
  const u = new URL(url);
  // URL keeps the brackets on an ipv6 literal hostname; dns.lookup
  // refuses them, which made every ipv6 literal a "dns failure".
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const addrs = await dns.lookup(host, { all: true }).catch(() => []);
  if (!addrs.length) throw new SsrfError('dns failed for ' + u.hostname);
  for (const a of addrs) {
    if (isPrivateIp(a.address)) throw new SsrfError('private address ' + a.address);
  }
}
