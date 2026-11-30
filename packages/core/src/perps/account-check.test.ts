import { describe, expect, it } from 'vitest';
import type { ReadAuth } from '../kalshi/client';
import type { PerpFeeRates, PerpsApiLimits } from '../kalshi/margin-account';
import {
  createPerpsAccountCheck,
  LINE_FEES_UNREAD,
  LINE_MARGIN_OFF,
  LINE_MARGIN_ON,
  LINE_MARGIN_UNREAD,
  LINE_TIER_UNREAD,
  lineFeeMissing,
  lineFeesRead,
  lineTier,
  PERPS_MARKETS,
} from './account-check';

const KEY_A = { keyId: 'key-a', signer: {} } as unknown as ReadAuth;
const KEY_B = { keyId: 'key-b', signer: {} } as unknown as ReadAuth;
const LIMITS: PerpsApiLimits = { usageTier: 'basic', read: { refillRate: 400, capacity: 400 }, write: { refillRate: 200, capacity: 200 } };
const rates = (tickers: string[]): PerpFeeRates => ({ maker: new Map(tickers.map((t) => [t, '0.0005'])), taker: new Map(tickers.map((t) => [t, '0.0012'])) });
const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function setup(o: { enabled?: () => Promise<boolean>; limits?: () => Promise<PerpsApiLimits>; fees?: () => Promise<PerpFeeRates> } = {}) {
  let key: ReadAuth | undefined = KEY_A;
  const asked: string[] = [];
  const logs: string[] = [];
  const account = {
    enabled: async (auth: ReadAuth) => (asked.push(`enabled:${auth.keyId}`), (o.enabled ?? (async () => true))()),
    perpsLimits: async (auth: ReadAuth) => (asked.push(`limits:${auth.keyId}`), (o.limits ?? (async () => LIMITS))()),
    feeRates: async (auth: ReadAuth) => (asked.push(`fees:${auth.keyId}`), (o.fees ?? (async () => rates([...PERPS_MARKETS])))()),
  };
  const check = createPerpsAccountCheck({ account, auth: () => key, log: (l) => void logs.push(l) });
  return { check, asked, logs, setKey: (k: ReadAuth | undefined) => (key = k) };
}

describe('the perps account check (decision 32)', () => {
  it("says whether margin is on, the tier and its buckets, and that decision 30's markets have fee rates", async () => {
    const t = setup();
    t.check.keysChanged();
    await flush();
    expect(t.logs).toEqual([LINE_MARGIN_ON, lineTier('basic', 400, 200), lineFeesRead(['KXBTCPERP', 'KXETHPERP'])]);
    expect(t.logs[1]).toBe('perps: the perps API tier is basic (400 read and 200 write tokens a second)');
    expect(t.logs[2]).toBe('perps: fee rates are read for KXBTCPERP and KXETHPERP');
    expect(t.asked).toEqual(['enabled:key-a', 'limits:key-a', 'fees:key-a']);
  });

  it('says margin is off, and names each market with no maker or taker rate', async () => {
    const t = setup({ enabled: async () => false, fees: async () => ({ maker: new Map([['KXBTCPERP', '0.0005'], ['KXETHPERP', '0.0005']]), taker: new Map([['KXBTCPERP', '0.0012']]) }) });
    t.check.keysChanged();
    await flush();
    expect(t.logs).toEqual([LINE_MARGIN_OFF, lineTier('basic', 400, 200), lineFeeMissing('KXETHPERP')]);
  });

  it('says each read that failed, in a line of its own with no detail, and the others still run', async () => {
    const boom = async (): Promise<never> => {
      throw new Error('401 SECRET body');
    };
    const t = setup({ enabled: boom, limits: boom, fees: boom });
    t.check.keysChanged();
    await flush();
    expect(t.logs).toEqual([LINE_MARGIN_UNREAD, LINE_TIER_UNREAD, LINE_FEES_UNREAD]);
    for (const l of t.logs) expect(l).not.toContain('SECRET');
  });

  it("never logs a tier word that isn't plain letters", async () => {
    const t = setup({ limits: async () => ({ ...LIMITS, usageTier: 'basic\nfake line' }) });
    t.check.keysChanged();
    await flush();
    expect(t.logs[1]).toBe(lineTier('unnamed', 400, 200));
  });

  it('reads nothing without a read key, and reads again when one comes', async () => {
    const t = setup();
    t.setKey(undefined);
    t.check.keysChanged();
    await flush();
    expect(t.asked).toEqual([]);
    t.setKey(KEY_B);
    t.check.keysChanged();
    await flush();
    expect(t.asked).toEqual(['enabled:key-b', 'limits:key-b', 'fees:key-b']);
  });

  it("drops a run's lines when the keys changed while it read, and runs again for the key held now", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let first = true;
    const t = setup({
      enabled: async () => {
        if (first) {
          first = false;
          await gate;
          return false; // the old key's answer, which must not be said
        }
        return true;
      },
    });
    t.check.keysChanged();
    await flush();
    t.setKey(KEY_B);
    t.check.keysChanged();
    release();
    await flush();
    expect(t.logs).toEqual([LINE_MARGIN_ON, lineTier('basic', 400, 200), lineFeesRead(PERPS_MARKETS)]);
    // The old key's run read no more after the change: only the new key signed the tier and fee reads.
    expect(t.asked).toEqual(['enabled:key-a', 'enabled:key-b', 'limits:key-b', 'fees:key-b']);
  });

  it("drops the lines of a run whose key changed during its last read, the fee rates", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let first = true;
    const t = setup({
      enabled: async () => first,
      fees: async () => {
        if (first) {
          first = false;
          await gate;
          return rates([]); // the old key's answer, which must not be said
        }
        return rates([...PERPS_MARKETS]);
      },
    });
    t.check.keysChanged();
    await flush();
    t.setKey(KEY_B);
    t.check.keysChanged();
    release();
    await flush();
    expect(t.logs).toEqual([LINE_MARGIN_OFF, lineTier('basic', 400, 200), lineFeesRead(PERPS_MARKETS)]);
  });

  it('says nothing after stop, and a log that throws stops nothing', async () => {
    const t = setup();
    t.check.keysChanged();
    t.check.stop();
    await flush();
    expect(t.logs).toEqual([]);
    const throwing = createPerpsAccountCheck({
      account: { enabled: async () => true, perpsLimits: async () => LIMITS, feeRates: async () => rates([...PERPS_MARKETS]) },
      auth: () => KEY_A,
      log: () => {
        throw new Error('log');
      },
    });
    expect(() => throwing.keysChanged()).not.toThrow();
    await flush();
  });
});
