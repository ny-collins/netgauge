const { clientKey } = require('../lib/clientKey');

describe('clientKey', () => {
  test('IPv4 is used as is', () => {
    expect(clientKey('203.0.113.7')).toBe('203.0.113.7');
  });

  test('IPv4-mapped IPv6 is unwrapped, in both notations', () => {
    expect(clientKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(clientKey('::ffff:cb00:7107')).toBe('203.0.113.7');
  });

  test('addresses in the same IPv6 /64 share a key, other /64s do not', () => {
    const a = clientKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd');
    expect(clientKey('2001:db8:1:2:1111:2222:3333:4444')).toBe(a);
    expect(clientKey('2001:db8:1:3::1')).not.toBe(a);
    expect(clientKey('2001:DB8:1:2::9')).toBe(a);
  });

  test('zone ids are ignored; junk and empty input do not throw', () => {
    expect(clientKey('fe80::1%eth0')).toBe(clientKey('fe80::2'));
    expect(clientKey('')).toBe('unknown');
    expect(clientKey(undefined)).toBe('unknown');
    expect(clientKey('not:an:address')).toBe('not:an:address');
  });
});
