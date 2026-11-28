import { isIPv4, isIPv6 } from 'node:net';

/**
 * SSRF IP classifier (BUILD_SPEC 5.6): may HookRelay open a connection to this address?
 *
 * A customer's endpoint URL is attacker-controlled input. Without this check, someone could register
 * `https://169.254.169.254/latest/meta-data/` (the cloud metadata service, which hands out credentials)
 * or an internal address like `http://10.0.0.5/admin`, and our worker would call it from inside our
 * network. So only addresses on the public internet are allowed.
 *
 * IPv6 has several ways to carry an IPv4 address inside it (`::ffff:127.0.0.1` and friends); those are
 * unpacked and judged by the IPv4 inside, otherwise they would be an easy bypass.
 */

export type IpVerdict = { blocked: false } | { blocked: true; reason: string };

const ALLOWED: IpVerdict = { blocked: false };
const blocked = (reason: string): IpVerdict => ({ blocked: true, reason });

// ---------- IPv4 ----------

/** [network, prefix length, reason]. Everything listed is not reachable on the public internet. */
const IPV4_BLOCKED: readonly (readonly [string, number, string])[] = [
  ['0.0.0.0', 8, 'this network'],
  ['10.0.0.0', 8, 'private network'],
  ['100.64.0.0', 10, 'carrier-grade NAT'],
  ['127.0.0.0', 8, 'loopback'],
  ['169.254.0.0', 16, 'link-local (cloud metadata service)'],
  ['172.16.0.0', 12, 'private network'],
  ['192.0.0.0', 24, 'IETF protocol assignments'],
  ['192.0.2.0', 24, 'documentation'],
  ['192.88.99.0', 24, '6to4 relay anycast'],
  ['192.168.0.0', 16, 'private network'],
  ['198.18.0.0', 15, 'benchmarking'],
  ['198.51.100.0', 24, 'documentation'],
  ['203.0.113.0', 24, 'documentation'],
  ['224.0.0.0', 4, 'multicast'],
  ['240.0.0.0', 4, 'reserved (includes broadcast)'],
];

/** "a.b.c.d" -> unsigned 32-bit number. */
function ipv4ToNumber(text: string): number {
  return text.split('.').reduce((acc, part) => ((acc << 8) | Number(part)) >>> 0, 0);
}

const IPV4_RANGES = IPV4_BLOCKED.map(([network, bits, reason]) => {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return { base: ipv4ToNumber(network) & mask, mask, reason };
});

function classifyIpv4Number(value: number): IpVerdict {
  for (const range of IPV4_RANGES) {
    if ((value & range.mask) >>> 0 === range.base >>> 0) return blocked(range.reason);
  }
  return ALLOWED;
}

// ---------- IPv6 ----------

/** Parses an IPv6 address (optionally in [brackets] or with a %zone) into 8 numbers of 16 bits. */
function parseIpv6(input: string): number[] | null {
  let text = input.startsWith('[') && input.endsWith(']') ? input.slice(1, -1) : input;
  const zone = text.indexOf('%');
  if (zone !== -1) text = text.slice(0, zone);
  if (!isIPv6(text)) return null;

  // A trailing dotted IPv4 ("::ffff:1.2.3.4") becomes two 16-bit groups.
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = ipv4ToNumber(tail);
    text = `${text.slice(0, lastColon + 1)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }

  const halves = text.split('::');
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const groups =
    halves.length === 1
      ? head
      : [...head, ...Array<string>(8 - head.length - rest.length).fill('0'), ...rest];
  if (groups.length !== 8) return null;
  return groups.map((group) => parseInt(group, 16));
}

function classifyIpv6(g: number[]): IpVerdict {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
  const embeddedV4 = ((g6 << 16) | g7) >>> 0;
  const firstFiveZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;

  if (firstFiveZero && g5 === 0 && g6 === 0 && g7 === 0) return blocked('unspecified address');
  if (firstFiveZero && g5 === 0 && g6 === 0 && g7 === 1) return blocked('loopback');

  // ::ffff:a.b.c.d (IPv4-mapped): this IS the IPv4 address, judge it as one.
  if (firstFiveZero && g5 === 0xffff) {
    const inner = classifyIpv4Number(embeddedV4);
    return inner.blocked ? blocked(`IPv4-mapped ${inner.reason}`) : ALLOWED;
  }
  // ::a.b.c.d (IPv4-compatible, deprecated since 2006): nothing legitimate uses it.
  if (firstFiveZero && g5 === 0) return blocked('IPv4-compatible address (deprecated)');

  // 64:ff9b::/96 (NAT64): the gateway forwards to the IPv4 inside.
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    const inner = classifyIpv4Number(embeddedV4);
    return inner.blocked ? blocked(`NAT64 ${inner.reason}`) : ALLOWED;
  }
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return blocked('local-use NAT64');

  // 2002::/16 (6to4): the IPv4 sits in groups 1-2.
  if (g0 === 0x2002) {
    const inner = classifyIpv4Number(((g1 << 16) | g2) >>> 0);
    return inner.blocked ? blocked(`6to4 ${inner.reason}`) : ALLOWED;
  }
  if (g0 === 0x2001 && g1 === 0) return blocked('Teredo tunnel');
  if (g0 === 0x2001 && g1 === 0xdb8) return blocked('documentation');
  if (g0 === 0x100 && g1 === 0 && g2 === 0 && g3 === 0) return blocked('discard-only');
  if ((g0 & 0xfe00) === 0xfc00) return blocked('unique local address (private)');
  if ((g0 & 0xffc0) === 0xfe80) return blocked('link-local');
  if ((g0 & 0xffc0) === 0xfec0) return blocked('site-local (deprecated)');
  if ((g0 & 0xff00) === 0xff00) return blocked('multicast');

  // Only global unicast (2000::/3) is the public internet; everything else is reserved.
  if ((g0 & 0xe000) !== 0x2000) return blocked('not a global unicast address');
  return ALLOWED;
}

/**
 * Classifies one IP address (IPv4 dotted quad, or IPv6 with or without brackets).
 * Anything that is not a valid IP address is blocked.
 */
export function classifyIp(address: string): IpVerdict {
  if (isIPv4(address)) return classifyIpv4Number(ipv4ToNumber(address));
  const groups = parseIpv6(address);
  if (groups === null) return blocked('not an IP address');
  return classifyIpv6(groups);
}
