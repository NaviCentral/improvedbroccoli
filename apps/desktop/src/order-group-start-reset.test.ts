import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOrderGroupStartReset } from './order-group-start-reset';
import type { ResetGroup } from './kill-switch';

const CONFIRMED = 'order group: reset at start-up (confirmed)';
const UNCONFIRMED = 'order group: reset at start-up could not be confirmed; it stays as it was';

function setup(o: { latched?: boolean | (() => boolean); groups?: string[]; reset?: ResetGroup; timeoutMs?: number } = {}) {
  const lines: string[] = [];
  const reset = vi.fn<ResetGroup>(o.reset ?? (async () => 'confirmed'));
  const sr = createOrderGroupStartReset({
    latched: () => (typeof o.latched === 'function' ? o.latched() : (o.latched ?? false)),
    groups: () => o.groups ?? ['g1', 'g2'],
    reset,
    log: (l) => lines.push(l),
    timeoutMs: o.timeoutMs,
  });
  return { sr, reset, lines };
}

afterEach(() => vi.useRealTimers());

describe('the start-up reset of the order groups (Kenning\'s decision 62)', () => {
  it('is skipped while latched, and when the latch cannot be read', async () => {
    const a = setup({ latched: true });
    a.sr.onClean();
    const b = setup({
      latched: () => {
        throw new Error('x');
      },
    });
    b.sr.onClean();
    await Promise.resolve();
    expect(a.reset).not.toHaveBeenCalled();
    expect(b.reset).not.toHaveBeenCalled();
    expect(a.lines).toEqual(['order group: the start-up reset is skipped: improvedbroccoli is latched']);
    expect(b.lines).toEqual(['order group: the start-up reset is skipped: improvedbroccoli is latched']);
  });

  it('resets every group, confirmed or not', async () => {
    const { sr, reset, lines } = setup({ groups: ['g1', 'g2'], reset: async (id) => (id === 'g1' ? 'confirmed' : 'retry') });
    sr.onClean();
    await vi.waitFor(() => expect(lines).toHaveLength(2));
    expect(reset.mock.calls.map((c) => c[0])).toEqual(['g1', 'g2']);
    expect(reset.mock.calls[0]![1]).toBeInstanceOf(AbortSignal);
    expect([...lines].sort()).toEqual([CONFIRMED, UNCONFIRMED].sort());
  });

  it('runs only on the first clean report of the app: every later one is skipped, with a line', async () => {
    const { sr, reset, lines } = setup({ groups: ['g1'] });
    sr.onClean();
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    sr.onClean();
    sr.onClean();
    expect(reset).toHaveBeenCalledTimes(1);
    expect(lines.slice(1)).toEqual(Array(2).fill("order group: the start-up reset is skipped: it runs only on the app's first core run"));
  });

  it('a first report skipped for the latch still uses up the run: a later report does not reset', async () => {
    let latched = true;
    const { sr, reset, lines } = setup({ latched: () => latched });
    sr.onClean();
    latched = false;
    sr.onClean();
    await Promise.resolve();
    expect(reset).not.toHaveBeenCalled();
    expect(lines).toEqual([
      'order group: the start-up reset is skipped: improvedbroccoli is latched',
      "order group: the start-up reset is skipped: it runs only on the app's first core run",
    ]);
  });

  it('reads the latch again before each group: one latched between sends gets no reset, and the line is logged once', async () => {
    let latched = false;
    const lines: string[] = [];
    const reset = vi.fn<ResetGroup>(async () => {
      latched = true; // the first group's send latches improvedbroccoli
      return 'confirmed';
    });
    createOrderGroupStartReset({ latched: () => latched, groups: () => ['g1', 'g2', 'g3'], reset, log: (l) => lines.push(l) }).onClean();
    await vi.waitFor(() => expect(lines).toHaveLength(2));
    expect(reset.mock.calls.map((c) => c[0])).toEqual(['g1']);
    expect(lines.filter((l) => l.includes('improvedbroccoli is latched'))).toHaveLength(1);
    expect(lines).toContain(CONFIRMED);
  });

  it('a latch that throws before the second group counts as latched', async () => {
    let n = 0;
    const lines: string[] = [];
    const reset = vi.fn<ResetGroup>(async () => 'confirmed');
    createOrderGroupStartReset({
      latched: () => {
        if (++n > 2) throw new Error('x');
        return false;
      },
      groups: () => ['g1', 'g2'],
      reset,
      log: (l) => lines.push(l),
    }).onClean();
    await vi.waitFor(() => expect(lines).toHaveLength(2));
    expect(reset.mock.calls.map((c) => c[0])).toEqual(['g1']);
    expect(lines).toContain('order group: the start-up reset is skipped: improvedbroccoli is latched');
  });

  it('counts a throwing reset (sync or async) as not confirmed', async () => {
    const a = setup({
      groups: ['g1'],
      reset: () => {
        throw new Error('x');
      },
    });
    const b = setup({ groups: ['g1'], reset: () => Promise.reject(new Error('x')) });
    a.sr.onClean();
    b.sr.onClean();
    await vi.waitFor(() => expect(a.lines.length + b.lines.length).toBe(2));
    expect(a.lines).toEqual([UNCONFIRMED]);
    expect(b.lines).toEqual([UNCONFIRMED]);
  });

  it('counts a timeout as not confirmed and aborts the call', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const { sr, lines } = setup({
      groups: ['g1'],
      timeoutMs: 50,
      reset: (_id, s) => {
        signal = s;
        return new Promise(() => undefined);
      },
    });
    sr.onClean();
    await vi.advanceTimersByTimeAsync(51);
    expect(lines).toEqual([UNCONFIRMED]);
    expect(signal?.aborted).toBe(true);
  });

  it('does nothing when there is no group', async () => {
    const { sr, reset, lines } = setup({ groups: [] });
    sr.onClean();
    await Promise.resolve();
    expect(reset).not.toHaveBeenCalled();
    expect(lines).toEqual(['order group: the start-up reset has no group to reset']);
  });
});

describe('main.ts wiring of the start-up reset (Kenning\'s decision 62)', () => {
  const main = readFileSync(new URL('./main.ts', import.meta.url), 'utf8');
  const code = main.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ 	]*\/\/.*$/gm, '').replace(/ \/\/ .*$/gm, '');

  it('reads the latch fail-closed, and resets through the order-group calls', () => {
    const block = code.match(/orderGroupStartReset = createOrderGroupStartReset\(\{[\s\S]*?\}\);/)?.[0] ?? '';
    expect(block).toContain('latched: () => latchHolder?.isLatched() ?? true,');
    expect(block).toContain('reset: groupCalls.reset,');
  });

  it("the core's clean report calls onClean, and its status goes to the holder", () => {
    expect(code).toMatch(/case 'order-groups-clean':\s*if \(orderGroupStartReset\) orderGroupStartReset\.onClean\(\);/);
    expect(code).toMatch(/case 'order-group-status':\s*orderGroupStatus\.set\(msg\.status\);/);
  });

  it('does not re-arm the start-up reset when the core exits', () => {
    expect(code).not.toContain('coreExited');
  });
});
