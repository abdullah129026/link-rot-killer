import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPrivateIp, assertPublicUrl, SsrfError } from '../lib/crawl/ssrf.js';

test('refuses private ipv4 ranges', () => {
  for (const ip of ['10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1', '127.0.0.1', '169.254.1.1', '0.0.0.0']) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
});

test('allows public ipv4', () => {
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.15.0.1', '172.32.0.1']) {
    assert.equal(isPrivateIp(ip), false, ip);
  }
});

test('refuses ipv6 loopback, unique-local, link-local and mapped ipv4', () => {
  assert.equal(isPrivateIp('::1'), true);
  assert.equal(isPrivateIp('fc00::1'), true);
  assert.equal(isPrivateIp('fd12:3456::1'), true);
  assert.equal(isPrivateIp('fe80::1'), true);
  assert.equal(isPrivateIp('::ffff:10.0.0.1'), true);
  assert.equal(isPrivateIp('::ffff:8.8.8.8'), false);
});

test('refuses unparseable addresses', () => {
  assert.equal(isPrivateIp('999.1.1.1'), true);
  assert.equal(isPrivateIp('nope'), true);
});

test('assertPublicUrl refuses localhost without hitting the network', async () => {
  await assert.rejects(() => assertPublicUrl('http://localhost:3000/x'), SsrfError);
  await assert.rejects(() => assertPublicUrl('http://127.0.0.1/x'), SsrfError);
});

test('refuses non-global ipv4: CGNAT, benchmarking, docs, multicast, reserved', () => {
  for (const ip of [
    '100.64.0.1', '100.100.100.200', '100.127.255.255', // shared address space (cloud metadata lives here)
    '192.0.0.170', '192.88.99.1', // NAT64 well-known / deprecated 6to4 relay
    '192.0.2.1', '198.51.100.1', '203.0.113.1', // TEST-NET documentation
    '198.18.0.1', '198.19.255.255', // benchmarking
    '224.0.0.1', '239.255.255.255', // multicast
    '240.0.0.1', '255.255.255.255', // reserved + broadcast
  ]) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  for (const ip of ['100.63.255.255', '100.128.0.1', '198.17.0.1', '198.20.0.1', '223.255.255.255']) {
    assert.equal(isPrivateIp(ip), false, ip);
  }
});

test('refuses ipv6 forms that embed a private ipv4', () => {
  for (const ip of [
    '::ffff:7f00:1', // mapped 127.0.0.1, hex form DNS returns
    '::ffff:a9fe:a9fe', // mapped 169.254.169.254 metadata
    '0:0:0:0:0:ffff:127.0.0.1', // mapped, expanded
    '::127.0.0.1', // ipv4-compatible
    '64:ff9b::a9fe:a9fe', // NAT64 well-known prefix embedding metadata
    '64:ff9b:1::1', // local-use NAT64
    '2002:7f00:1::1', // 6to4 embedding 127.0.0.1
    '2001:0:4136:e378:8000:63bf:3fff:fdd2', // Teredo
  ]) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  // The same wrappers around a public ipv4 stay allowed.
  assert.equal(isPrivateIp('::ffff:808:808'), false);
  assert.equal(isPrivateIp('64:ff9b::808:808'), false);
  assert.equal(isPrivateIp('2002:808:808::1'), false);
});

test('refuses other non-global ipv6 ranges', () => {
  for (const ip of ['ff02::1', 'fec0::1', '100::1', '2001:db8::1', '2001:2::1', '2001:20::1', '5f00::1']) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  assert.equal(isPrivateIp('2606:4700:4700::1111'), false);
  assert.equal(isPrivateIp('2001:4860:4860::8888'), false);
});

test('assertPublicUrl checks ip literals, ipv6 brackets included', async () => {
  await assert.rejects(() => assertPublicUrl('http://100.100.100.200/'), SsrfError);
  await assert.rejects(() => assertPublicUrl('http://[::ffff:7f00:1]/'), SsrfError);
  await assert.rejects(() => assertPublicUrl('http://[64:ff9b::a9fe:a9fe]/'), SsrfError);
  // A public ipv6 literal is a legitimate target, not a DNS failure.
  await assertPublicUrl('http://[2606:4700:4700::1111]/');
});
