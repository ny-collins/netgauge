'use strict';

/**
 * Key that identifies a client for rate limits and byte budgets.
 *
 * IPv4 is used as is and IPv4-mapped IPv6 is unwrapped. Any other IPv6 address
 * collapses to its /64, because one subscriber normally controls a whole /64
 * and could otherwise rotate through addresses to dodge per-client limits.
 */
function clientKey(ip) {
  if (typeof ip !== 'string' || ip === '') return 'unknown';
  let addr = ip.trim().toLowerCase();
  const zone = addr.indexOf('%');
  if (zone !== -1) addr = addr.slice(0, zone);
  if (!addr.includes(':')) return addr;

  const groups = expandIPv6(addr);
  if (!groups) return addr;

  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join('.');
  }
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(':')}::/64`;
}

// Returns eight 16-bit numbers, or null if the text is not a valid IPv6 address.
function expandIPv6(addr) {
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const parse = (part) => {
    if (part === '') return [];
    const out = [];
    for (const g of part.split(':')) {
      if (g.includes('.')) {
        const o = g.split('.').map(Number);
        if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        out.push((o[0] << 8) | o[1], (o[2] << 8) | o[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
        out.push(parseInt(g, 16));
      }
    }
    return out;
  };
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - tail.length;
  if (fill < 1) return null;
  return [...head, ...new Array(fill).fill(0), ...tail];
}

module.exports = { clientKey };
