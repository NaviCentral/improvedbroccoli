import { describe, expect, it } from 'vitest';
import { addressVerdict, environmentOfHost, FEED_SCHEMES, isLoopbackHost, KALSHI_BASE_URLS, KALSHI_FEED_URLS, REST_SCHEMES } from './hosts';

describe('environmentOfHost', () => {
  it('knows production by kalshi.com and its subdomains, the older host included', () => {
    expect(environmentOfHost('kalshi.com')).toBe('production');
    expect(environmentOfHost('external-api.kalshi.com')).toBe('production');
    expect(environmentOfHost('external-api-ws.kalshi.com')).toBe('production');
    expect(environmentOfHost('api.elections.kalshi.com')).toBe('production');
  });

  it("recognises Kalshi's demo domain (kalshi.co and its subdomains, the older host included), only so it can be refused", () => {
    expect(environmentOfHost('kalshi.co')).toBe('demo');
    expect(environmentOfHost('external-api.demo.kalshi.co')).toBe('demo');
    expect(environmentOfHost('demo-api.kalshi.co')).toBe('demo');
  });

  it('drops trailing dots, and reads the hostname a URL parser gives (lower-cased)', () => {
    expect(environmentOfHost('api.elections.kalshi.com.')).toBe('production');
    expect(environmentOfHost('demo-api.kalshi.co.')).toBe('demo');
    expect(environmentOfHost('demo-api.kalshi.co..')).toBe('demo');
    expect(environmentOfHost(new URL('wss://DEMO-API.Kalshi.CO/x').hostname)).toBe('demo');
  });

  it('calls look-alikes and other hosts neither', () => {
    for (const host of ['kalshi.com.cn', 'notkalshi.com', 'notkalshi.co', 'kalshi.co.uk', 'kalshi.com.evil.example', 'evil-kalshi.co', 'kalshi.org', '127.0.0.1', 'localhost', '']) {
      expect(environmentOfHost(host), host).toBeUndefined();
    }
  });
});

describe('isLoopbackHost', () => {
  it('accepts 127.0.0.0/8, localhost and ::1 (bracketed or not)', () => {
    for (const host of ['127.0.0.1', '127.1.2.3', '127.255.255.255', 'localhost', 'LOCALHOST', '::1', '[::1]']) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
    expect(isLoopbackHost(new URL('ws://127.0.0.1:1234/x').hostname)).toBe(true);
    expect(isLoopbackHost(new URL('ws://[::1]:1234/x').hostname)).toBe(true);
  });

  it('refuses everything else', () => {
    for (const host of ['128.0.0.1', '10.0.0.1', '192.168.1.1', '0.0.0.0', '127.0.0.256', '127.0.0', '127.0.0.1.example.com', 'localhost.example.com', 'localhost.', '127.0.0.1.', 'notlocalhost', '::2', '[::2]', 'external-api.kalshi.com', '']) {
      expect(isLoopbackHost(host), host).toBe(false);
    }
  });
});

describe('addressVerdict, for the REST client and the live feed', () => {
  const both = [
    ['REST', REST_SCHEMES, 'https:', 'http:'],
    ['feed', FEED_SCHEMES, 'wss:', 'ws:'],
  ] as const;

  it('takes the secure scheme on its own Kalshi domain, and the plain one on this PC, for each sender', () => {
    for (const [who, schemes, secure, local] of both) {
      expect(schemes, who).toEqual({ secure, local });
      expect(addressVerdict(`${secure}//external-api.kalshi.com/x`, 'production', schemes), who).toBe('taken');
      expect(addressVerdict(`${secure}//demo-api.kalshi.co/x`, 'production', schemes), who).toBe('other-environment');
      expect(addressVerdict(`${local}//127.0.0.1:9/x`, 'production', schemes), who).toBe('taken');
      expect(addressVerdict(`${local}//localhost/x`, 'production', schemes), who).toBe('taken');
      // The other sender's schemes are not taken.
      const [otherSecure, otherLocal] = who === 'REST' ? ['wss:', 'ws:'] : ['https:', 'http:'];
      expect(addressVerdict(`${otherSecure}//external-api.kalshi.com/x`, 'production', schemes), who).toBe('refused');
      expect(addressVerdict(`${otherLocal}//127.0.0.1/x`, 'production', schemes), who).toBe('refused');
    }
  });

  it("tells apart an address that does not parse and one on Kalshi's demo domain (refused), whatever the scheme", () => {
    for (const [who, schemes, secure, local] of both) {
      for (const bad of ['not an address', '', `${secure}//`]) expect(addressVerdict(bad, 'production', schemes), `${who} ${bad}`).toBe('unreadable');
      for (const scheme of [secure, local, 'ftp:']) {
        expect(addressVerdict(`${scheme}//external-api.demo.kalshi.co/x`, 'production', schemes), `${who} ${scheme}`).toBe('other-environment');
        expect(addressVerdict(`${scheme}//u:pw@demo-api.kalshi.co/x?a=1`, 'production', schemes), `${who} ${scheme}`).toBe('other-environment');
      }
    }
  });

  it('refuses a user name, a password, a query or a fragment, on Kalshi and on this PC, and the rest', () => {
    for (const [who, schemes, secure, local] of both) {
      const refused = [
        `${secure}//u@external-api.kalshi.com/x`, `${secure}//:pw@external-api.kalshi.com/x`, `${secure}//u:pw@external-api.kalshi.com/x`,
        `${secure}//external-api.kalshi.com/x?a=1`, `${secure}//external-api.kalshi.com/x#f`,
        `${local}//u@127.0.0.1/x`, `${local}//:pw@127.0.0.1/x`, `${local}//127.0.0.1/x?a=1`, `${local}//127.0.0.1/x#f`,
        `${secure}//kalshi.com.cn/x`, `${secure}//example.test/x`, `${local}//external-api.kalshi.com/x`, `${secure}//127.0.0.1/x`,
        `${local}//10.0.0.1/x`, `ftp://external-api.kalshi.com/x`,
      ];
      for (const a of refused) expect(addressVerdict(a, 'production', schemes), `${who} ${a}`).toBe('refused');
      // An empty query or fragment is none at all to the parser, but a route added after it would be query or fragment text: refused.
      expect(addressVerdict(`${secure}//external-api.kalshi.com/x?`, 'production', schemes), who).toBe('refused');
      expect(addressVerdict(`${secure}//external-api.kalshi.com/x#`, 'production', schemes), who).toBe('refused');
      expect(addressVerdict(`${local}//127.0.0.1/x?`, 'production', schemes), who).toBe('refused');
    }
  });

  it('keeps its schemes frozen, so a stray write cannot change the rule for either sender', () => {
    for (const [who, schemes] of both) {
      expect(Object.isFrozen(schemes), who).toBe(true);
    }
  });
});

describe("Kalshi's documented addresses", () => {
  it('are taken by the REST rule for production only (the demo address is refused), and cannot be changed', () => {
    expect(KALSHI_BASE_URLS).toEqual({
      production: 'https://external-api.kalshi.com/trade-api/v2',
    });
    expect(addressVerdict(KALSHI_BASE_URLS.production, 'production', REST_SCHEMES)).toBe('taken');
    expect(addressVerdict('https://external-api.demo.kalshi.co/trade-api/v2', 'production', REST_SCHEMES)).toBe('other-environment');
    expect(Object.isFrozen(KALSHI_BASE_URLS)).toBe(true);
  });
});

describe("Kalshi's documented feed addresses", () => {
  it('are taken by the feed rule for production only (the demo address is refused), and cannot be changed', () => {
    expect(KALSHI_FEED_URLS).toEqual({
      production: 'wss://external-api-ws.kalshi.com/trade-api/ws/v2',
    });
    expect(addressVerdict(KALSHI_FEED_URLS.production, 'production', FEED_SCHEMES)).toBe('taken');
    expect(addressVerdict('wss://external-api-ws.demo.kalshi.co/trade-api/ws/v2', 'production', FEED_SCHEMES)).toBe('other-environment');
    expect(Object.isFrozen(KALSHI_FEED_URLS)).toBe(true);
  });
});
