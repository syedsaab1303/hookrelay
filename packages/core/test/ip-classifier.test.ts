import { describe, expect, it } from '@jest/globals';
import { classifyIp } from '../src/ip-classifier';

/** Table-driven (BUILD_SPEC 5.6): every blocked range, IPv6 and the IPv4-in-IPv6 forms. */
describe('classifyIp (SSRF)', () => {
  it.each([
    // IPv4
    ['0.0.0.0', 'this network'],
    ['0.1.2.3', 'this network'],
    ['10.0.0.1', 'private'],
    ['10.255.255.255', 'private'],
    ['100.64.0.1', 'carrier-grade NAT'],
    ['100.127.255.255', 'carrier-grade NAT'],
    ['127.0.0.1', 'loopback'],
    ['127.255.255.254', 'loopback'],
    ['169.254.169.254', 'metadata'],
    ['169.254.0.1', 'link-local'],
    ['172.16.0.1', 'private'],
    ['172.31.255.255', 'private'],
    ['192.0.0.8', 'IETF'],
    ['192.0.2.10', 'documentation'],
    ['192.168.1.1', 'private'],
    ['198.18.0.1', 'benchmarking'],
    ['198.19.255.255', 'benchmarking'],
    ['198.51.100.7', 'documentation'],
    ['203.0.113.9', 'documentation'],
    ['224.0.0.1', 'multicast'],
    ['239.255.255.250', 'multicast'],
    ['240.0.0.1', 'reserved'],
    ['255.255.255.255', 'reserved'],
    // IPv6
    ['::', 'unspecified'],
    ['::1', 'loopback'],
    ['[::1]', 'loopback'],
    ['0:0:0:0:0:0:0:1', 'loopback'],
    ['fe80::1', 'link-local'],
    ['fe80::1%eth0', 'link-local'],
    ['febf::1', 'link-local'],
    ['fec0::1', 'site-local'],
    ['fc00::1', 'unique local'],
    ['fd12:3456:789a::1', 'unique local'],
    ['ff02::1', 'multicast'],
    ['2001:db8::1', 'documentation'],
    ['2001:0:4136:e378::1', 'Teredo'],
    ['100::1', 'discard'],
    ['64:ff9b:1::1', 'local-use NAT64'],
    ['4000::1', 'not a global unicast'],
    // IPv4 hidden inside IPv6: the classic bypasses
    ['::ffff:127.0.0.1', 'IPv4-mapped loopback'],
    ['::ffff:7f00:1', 'IPv4-mapped loopback'],
    ['::ffff:169.254.169.254', 'IPv4-mapped link-local'],
    ['::ffff:10.1.2.3', 'IPv4-mapped private'],
    ['0:0:0:0:0:ffff:192.168.0.1', 'IPv4-mapped private'],
    ['::127.0.0.1', 'IPv4-compatible'],
    ['::8.8.8.8', 'IPv4-compatible'],
    ['64:ff9b::127.0.0.1', 'NAT64 loopback'],
    ['64:ff9b::a9fe:a9fe', 'NAT64 link-local'],
    ['2002:7f00:1::1', '6to4 loopback'],
    ['2002:a00:1::', '6to4 private'],
    // not an address at all
    ['', 'not an IP'],
    ['localhost', 'not an IP'],
    ['999.1.1.1', 'not an IP'],
    ['1.2.3', 'not an IP'],
    ['2130706433', 'not an IP'],
  ])('blocks %p (%s)', (address, reason) => {
    const verdict = classifyIp(address);
    expect(verdict.blocked).toBe(true);
    if (verdict.blocked) expect(verdict.reason).toContain(reason);
  });

  it.each([
    ['8.8.8.8'],
    ['1.1.1.1'],
    ['93.184.216.34'],
    ['100.63.255.255'], // just below carrier-grade NAT
    ['100.128.0.0'], // just above it
    ['172.15.255.255'], // just below 172.16/12
    ['172.32.0.0'], // just above it
    ['169.253.255.255'],
    ['192.169.0.1'],
    ['223.255.255.255'], // last address before multicast
    ['2606:4700:4700::1111'],
    ['2a00:1450:4001:82a::200e'],
    ['[2001:4860:4860::8888]'],
    ['::ffff:8.8.8.8'], // a mapped PUBLIC address is just that public address
    ['64:ff9b::808:808'], // NAT64 of 8.8.8.8
    ['2002:808:808::1'], // 6to4 of 8.8.8.8
  ])('allows the public address %p', (address) => {
    expect(classifyIp(address)).toEqual({ blocked: false });
  });
});
