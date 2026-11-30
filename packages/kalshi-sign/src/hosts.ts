/**
 * Which Kalshi environment a host belongs to, whether a host is this machine, and the address rule built on them.
 *
 * Every sender of signed headers decides by `addressVerdict` where it may send: the core's REST client and live feed, and the key
 * bootstrap's signed call (`@improvedbroccoli/kalshi-keys`). It lives here, beside the signing, because all of them depend on this package
 * (the keys package sits below the core, so the rule can't live in the core); guarded with it.
 */

/** The Kalshi environment a sender works in: production only (Kenning's decisions 24 and 28; Kalshi's demo is never used). */
export type KalshiEnvironment = 'production';

/**
 * The environment a Kalshi host belongs to: production, or Kalshi's demo, whose domain is recognised only so that an address on it is
 * refused as `other-environment` (demo keys work only against demo, and improvedbroccoli never talks to demo).
 */
export type KalshiHostEnvironment = 'production' | 'demo';

/**
 * Kalshi's recommended REST addresses (docs.kalshi.com, "API Environments", checked 2026-11-16): the core's client and the key
 * setup both send to these, and `addressVerdict` takes them.
 */
export const KALSHI_BASE_URLS: Readonly<Record<KalshiEnvironment, string>> = Object.freeze({
  production: 'https://external-api.kalshi.com/trade-api/v2',
});

/**
 * Kalshi's WebSocket addresses for the live feed (docs/market-data.md, verified on docs.kalshi.com on 2026-11-16): the core gives
 * the feed one of these for a real run, and `addressVerdict` with `FEED_SCHEMES` takes each for its own environment only.
 */
export const KALSHI_FEED_URLS: Readonly<Record<KalshiEnvironment, string>> = Object.freeze({
  production: 'wss://external-api-ws.kalshi.com/trade-api/ws/v2',
});

/**
 * The environment whose Kalshi domain this host is on: production is `kalshi.com` and its subdomains (`external-api.kalshi.com`, and
 * the older `api.elections.kalshi.com`), demo is `kalshi.co` and its subdomains (`external-api.demo.kalshi.co`, and the older
 * `demo-api.kalshi.co`), recognised only so it can be refused. Any other host, such as a test's fake, is neither (undefined). `host` is a URL's hostname, which the URL
 * parser has lower-cased; a trailing dot (an absolute name, the same host) is dropped.
 */
export function environmentOfHost(host: string): KalshiHostEnvironment | undefined {
  const h = host.replace(/\.+$/, '');
  if (h === 'kalshi.com' || h.endsWith('.kalshi.com')) return 'production';
  if (h === 'kalshi.co' || h.endsWith('.kalshi.co')) return 'demo';
  return undefined;
}

/**
 * A URL's hostname that is this machine: `localhost`, `::1` (with or without the brackets a URL's hostname carries) or any of 127.0.0.0/8.
 * A trailing dot is NOT dropped here (unlike `environmentOfHost`): a name with a trailing dot may skip the hosts file and go to DNS, so
 * `localhost.` is not accepted as this machine. Bare `localhost` is taken by name: Windows answers it with loopback itself (its hosts
 * file says "localhost name resolution is handled within DNS itself"), as Chromium does. A URL parser has already made an IPv4
 * address canonical (`127.1`, `0x7f.1` and `127.0.0.1.` are `127.0.0.1`), and an IPv4-mapped IPv6 address (`[::ffff:7f00:1]`) is refused.
 */
export function isLoopbackHost(host: string): boolean {
  let h = host.toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h === 'localhost' || h === '::1') return true;
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  return m !== null && m.slice(1).every((part) => Number(part) <= 255);
}

/** The schemes a sender uses: `secure` to Kalshi itself, `local` (plain) to a test's fake on this PC. */
export interface AddressSchemes {
  secure: 'https:' | 'wss:';
  local: 'http:' | 'ws:';
}
/** The REST client's schemes. */
export const REST_SCHEMES: Readonly<AddressSchemes> = Object.freeze<AddressSchemes>({ secure: 'https:', local: 'http:' });
/** The live feed's schemes. */
export const FEED_SCHEMES: Readonly<AddressSchemes> = Object.freeze<AddressSchemes>({ secure: 'wss:', local: 'ws:' });

/** What `addressVerdict` found: the address is taken, or why it is not. */
export type AddressVerdict = 'taken' | 'unreadable' | 'other-environment' | 'refused';

/**
 * Whether a sender (the REST client and the key bootstrap with `REST_SCHEMES`, the live feed with `FEED_SCHEMES`)
 * may send to this address; what it sends carries signed headers. Taken: the secure scheme on Kalshi's production domain, or
 * the plain scheme on this PC (loopback) for a test's fake, either with no user name, password, query or fragment (not even an empty
 * `?` or `#`). Anything else is not: an address that does not parse (`unreadable`); one on Kalshi's demo domain, whatever its
 * scheme (`other-environment`); and the rest (`refused`): a host that is not Kalshi's (a mistyped or look-alike one), the plain
 * scheme to Kalshi, the secure one to this PC, any other scheme, or a user name, password, query or fragment. The WHATWG URL parser
 * gives the host that fetch and the WebSocket connect to (lower-cased, percent-decoded, IDN mapped, IPv4 forms made canonical), so the
 * check and the connection agree. The environment is taken as given: each sender checks at run time that it is `production` itself (the type alone does not
 * hold for a value read from a file or the page), and an address on Kalshi's demo domain is `other-environment` for it.
 */
export function addressVerdict(address: string, environment: KalshiEnvironment, schemes: Readonly<AddressSchemes>): AddressVerdict {
  let u: URL;
  try {
    u = new URL(address);
  } catch {
    return 'unreadable';
  }
  const hostEnvironment = environmentOfHost(u.hostname);
  if (hostEnvironment !== undefined && hostEnvironment !== environment) return 'other-environment';
  // A `?` or `#` anywhere, an empty one included (the parser drops those, but a route added after the address would become query or
  // fragment text, and the signed path would no longer be the one sent).
  if (u.username !== '' || u.password !== '' || /[?#]/.test(address)) return 'refused';
  if (u.protocol === schemes.secure && hostEnvironment === environment) return 'taken';
  if (u.protocol === schemes.local && isLoopbackHost(u.hostname)) return 'taken';
  return 'refused';
}
