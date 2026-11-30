import { describe, expect, it } from 'vitest';
import { createAuditWriter } from './audit-writer';
import type { AuditAddResult, AuditInput } from './types';

// The audit writer's diagnostic lines and the containment of throws (step 9c-iii, KaDesk's decision 43 point 6). Synthetic data only.

const row = (n: number): AuditInput => ({ atMs: 1_700_000_000_000 + n, source: 'core', kind: 'lock', outcome: 'locked' });

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

interface Pending {
  reject: (e: unknown) => void;
}

function setup(over: { log?: (l: string) => void; now?: () => number } = {}) {
  const pending: Pending[] = [];
  const sent: number[] = [];
  const lines: string[] = [];
  const timers: Array<{ fn: () => void; ms: number }> = [];
  let clock = 0;
  const writer = createAuditWriter({
    ledger: {
      isReady: () => true,
      addAudit: (input: AuditInput) => {
        sent.push(input.atMs - 1_700_000_000_000);
        return new Promise<AuditAddResult>((_resolve, reject) => pending.push({ reject }));
      },
    },
    log: over.log ?? ((l) => lines.push(l)),
    now: over.now ?? (() => clock),
    setTimer: (fn, ms) => {
      const t = { fn, ms };
      timers.push(t);
      return t;
    },
    clearTimer: () => {},
  });
  /** Refuses the oldest write in flight for good: the row is dropped with a line. */
  const drop = async (): Promise<void> => {
    pending.shift()!.reject(new Error('an audit row could not be read'));
    await flush();
  };
  return { writer, sent, lines, timers, drop, setClock: (v: number) => (clock = v) };
}

describe('the audit writer lines', () => {
  it('add never throws, even when copying the row throws', () => {
    const t = setup();
    const bad = {
      ...row(1),
      get note(): string {
        throw new Error('boom');
      },
    } as unknown as AuditInput;
    // the copy `{ ...row }` reads every own enumerable property, so the getter throws inside `add`
    expect(() => t.writer.add(bad)).not.toThrow();
    expect(t.writer.pending()).toBe(0);
    t.writer.add(row(2));
    expect(t.sent).toEqual([2]);
  });

  it('a line is said at most once a minute: 45 s later the same line is not said again, 60 s later it is', async () => {
    const t = setup();
    t.writer.add(row(1));
    t.writer.add(row(2));
    t.writer.add(row(3));
    await t.drop();
    expect(t.lines).toEqual(['ledger: an audit row could not be recorded']);
    t.setClock(45_000);
    await t.drop();
    expect(t.sent).toEqual([1, 2, 3]);
    expect(t.lines).toHaveLength(1);
    t.setClock(60_000);
    t.writer.add(row(4));
    await t.drop();
    expect(t.lines).toHaveLength(2);
  });

  it('a clock set back does not hold a line back: the line comes again', async () => {
    const t = setup();
    t.setClock(1_000_000);
    t.writer.add(row(1));
    t.writer.add(row(2));
    await t.drop();
    expect(t.lines).toHaveLength(1);
    t.setClock(950_000); // set back 50 s: less than a minute "since" the last line, but the clock is not trusted
    await t.drop();
    expect(t.lines).toHaveLength(2);
  });

  it('a failing log is contained: the next row is sent at once, with no wait set', async () => {
    const t = setup({
      log: () => {
        throw new Error('the log failed');
      },
    });
    t.writer.add(row(1));
    t.writer.add(row(2));
    await t.drop();
    expect(t.sent).toEqual([1, 2]);
    expect(t.timers).toHaveLength(0);
    expect(t.writer.pending()).toBe(1);
  });

  it('a failing clock is contained: the next row is sent at once, with no wait set', async () => {
    const t = setup({
      now: () => {
        throw new Error('the clock failed');
      },
    });
    t.writer.add(row(1));
    t.writer.add(row(2));
    await t.drop();
    expect(t.sent).toEqual([1, 2]);
    expect(t.timers).toHaveLength(0);
    expect(t.writer.pending()).toBe(1);
  });
});
