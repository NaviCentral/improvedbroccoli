import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOrderGroupStartReset } from './order-group-start-reset';
import type { ResetGroup } from './kill-switch';

const CONFIRMED = 'order group: reset at start-up (confirmed)';
const UNCONFIRMED = 'order group: reset at start-up could not be confirmed; trying again';
const PRESSING = 'order group: the start-up reset is skipped: a press of the kill switch is under way';

const built: { stop(): void }[] = [];

function setup(o: { pressing?: boolean | (() => boolean); groups?: string[] | (() => string[]); reset?: ResetGroup; timeoutMs?: number } = {}) {
  const lines: string[] = [];
  const reset = vi.fn<ResetGroup>(o.reset ?? (async () => 'confirmed'));
  const sr = createOrderGroupStartReset({
    pressing: () => (typeof o.pressing === 'function' ? o.pressing() : (o.pressing ?? false)),
    groups: () => (typeof o.groups === 'function' ? o.groups() : (o.groups ?? ['g1', 'g2'])),
    reset,
    log: (l) => lines.push(l),
    timeoutMs: o.timeoutMs,
  });
  built.push(sr);
  return { sr, reset, lines };
}

afterEach(() => {
  for (const sr of built.splice(0)) sr.stop(); // no retry outlives its test
  vi.useRealTimers();
});

describe("the start-up reset of the order groups (Kenning's decision 62; decision 43's 64a)", () => {
  it("is skipped while a press is under way (its resets cover the groups), and when that can't be read", async () => {
    const a = setup({ pressing: true });
    a.sr.onClean();
    const b = setup({
      pressing: () => {
        throw new Error('x');
      },
    });
    b.sr.onClean();
    await Promise.resolve();
    expect(a.reset).not.toHaveBeenCalled();
    expect(b.reset).not.toHaveBeenCalled();
    expect(a.lines).toEqual([PRESSING]);
    expect(b.lines).toEqual([PRESSING]);
  });

  it('reads any answer but exactly false as a press under way', async () => {
    for (const answer of [true, undefined, null, 0, 'no']) {
      const t = setup({ pressing: () => answer as unknown as boolean });
      t.sr.onClean();
      await Promise.resolve();
      expect(t.reset).not.toHaveBeenCalled();
      expect(t.lines).toEqual([PRESSING]);
    }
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

  it("a first report skipped for a press still uses up the run (the press's resets covered the groups): a later report does not reset", async () => {
    let pressing = true;
    const { sr, reset, lines } = setup({ pressing: () => pressing });
    sr.onClean();
    pressing = false;
    sr.onClean();
    await Promise.resolve();
    expect(reset).not.toHaveBeenCalled();
    expect(lines).toEqual([PRESSING, "order group: the start-up reset is skipped: it runs only on the app's first core run"]);
  });

  it('reads whether a press is under way again before each group: no reset is sent once one began, and the line is logged once', async () => {
    let pressing = false;
    const lines: string[] = [];
    const reset = vi.fn<ResetGroup>(async () => {
      pressing = true; // a press begins as the first group's reset is sent
      return 'confirmed';
    });
    createOrderGroupStartReset({ pressing: () => pressing, groups: () => ['g1', 'g2', 'g3'], reset, log: (l) => lines.push(l) }).onClean();
    await vi.waitFor(() => expect(lines).toHaveLength(2));
    expect(reset.mock.calls.map((c) => c[0])).toEqual(['g1']);
    expect(lines.filter((l) => l === PRESSING)).toHaveLength(1);
    expect(lines).toContain(CONFIRMED);
  });

  it('an answer that throws before the second group counts as a press under way', async () => {
    let n = 0;
    const lines: string[] = [];
    const reset = vi.fn<ResetGroup>(async () => 'confirmed');
    createOrderGroupStartReset({
      pressing: () => {
        if (++n > 2) throw new Error('x');
        return false;
      },
      groups: () => ['g1', 'g2'],
      reset,
      log: (l) => lines.push(l),
    }).onClean();
    await vi.waitFor(() => expect(lines).toHaveLength(2));
    expect(reset.mock.calls.map((c) => c[0])).toEqual(['g1']);
    expect(lines).toContain(PRESSING);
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

  it('tries an unconfirmed reset again after 1 s, then 2 s, doubling, until Kalshi confirms it (64a)', async () => {
    vi.useFakeTimers();
    let answers = ['retry', 'retry', 'retry', 'confirmed'];
    const { sr, reset, lines } = setup({ groups: ['g1'], reset: async () => answers.shift() as 'confirmed' | 'retry' });
    sr.onClean();
    await vi.advanceTimersByTimeAsync(0);
    expect(reset).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(reset).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(reset).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(reset).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(4000);
    expect(reset).toHaveBeenCalledTimes(4);
    expect(lines).toEqual([UNCONFIRMED, UNCONFIRMED, UNCONFIRMED, CONFIRMED]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reset).toHaveBeenCalledTimes(4); // confirmed: no more tries
    answers = [];
  });

  it('caps the wait between tries at 30 s', async () => {
    vi.useFakeTimers();
    const { sr, reset } = setup({ groups: ['g1'], reset: async () => 'retry' });
    sr.onClean();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000 + 8000 + 16000); // tries 2 to 6
    expect(reset).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(reset).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(1);
    expect(reset).toHaveBeenCalledTimes(7);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reset).toHaveBeenCalledTimes(8);
  });

  it('stops trying once a press is under way (its own resets cover the group), with the line once', async () => {
    vi.useFakeTimers();
    let pressing = false;
    const { sr, reset, lines } = setup({ groups: ['g1'], pressing: () => pressing, reset: async () => 'retry' });
    sr.onClean();
    await vi.advanceTimersByTimeAsync(0);
    pressing = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reset).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([UNCONFIRMED, PRESSING]);
  });

  it('stops trying a group main no longer holds', async () => {
    vi.useFakeTimers();
    let groups = ['g1', 'g2'];
    const { sr, reset } = setup({ groups: () => groups, reset: async () => 'retry' });
    sr.onClean();
    await vi.advanceTimersByTimeAsync(0);
    groups = ['g2'];
    await vi.advanceTimersByTimeAsync(1000);
    expect(reset.mock.calls.map((c) => c[0])).toEqual(['g1', 'g2', 'g2']);
  });

  it('stop() ends the retries and aborts a reset in flight', async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    let first = true;
    const { sr, reset } = setup({
      groups: ['g1'],
      reset: (_id, s) => {
        signals.push(s);
        if (first) {
          first = false;
          return Promise.resolve('retry');
        }
        return new Promise(() => undefined);
      },
    });
    sr.onClean();
    await vi.advanceTimersByTimeAsync(1000); // the second try is in flight
    expect(reset).toHaveBeenCalledTimes(2);
    sr.stop();
    expect(signals[1]?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reset).toHaveBeenCalledTimes(2);
    const later = setup({ groups: ['g1'], reset: async () => 'retry' });
    later.sr.stop();
    later.sr.onClean();
    await vi.advanceTimersByTimeAsync(0);
    expect(later.reset).not.toHaveBeenCalled(); // nothing starts after stop()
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

  it("reads whether the kill switch's press is under way, looks the groups up at the call, and resets through the order-group calls", () => {
    const block = code.match(/orderGroupStartReset = createOrderGroupStartReset\(\{[\s\S]*?\}\);/)?.[0] ?? '';
    expect(block).toContain('pressing: () => killSwitch?.pressUnderWay() !== undefined,');
    // The event groups and, while main knows the perps subaccount, the margin group (decision 52's 142a; kill-switch-groups.ts).
    expect(block).toContain('groups: () => pressGroups(groupsHolder?.groups() ?? []),');
    expect(block).toContain('reset: groupCalls.reset,');
  });

  it("the press calls the same groups, and the order-group calls know the margin group (decision 52's 142a)", () => {
    const press = code.match(/const built = createKillSwitch\(\{[\s\S]*?\}\);/)?.[0] ?? '';
    expect(press).toContain('groups: () => pressGroups(holder.groups()),');
    expect(code).toMatch(
      /const pressGroups = \(event: string\[\]\): string\[\] =>\s*groupsToCall\(event, groupsHolder\?\.marginGroup\(\), keyService === undefined \|\| !keyService\.loaded \? 'unknown' : keyService\.perpsSubaccountNow\(\)\);/,
    );
    const calls = code.match(/const groupCalls = createOrderGroupCalls\(\{[\s\S]*?\}\);/)?.[0] ?? '';
    expect(calls).toContain('marginGroup: () => groupsHolder?.marginGroup(),');
  });

  it("the core's clean report calls onClean, and its status goes to the holder", () => {
    expect(code).toMatch(/case 'order-groups-clean':\s*if \(orderGroupStartReset\) orderGroupStartReset\.onClean\(\);/);
    expect(code).toMatch(/case 'order-group-status':\s*orderGroupStatus\.set\(msg\.status\);/);
  });

  it('does not re-arm the start-up reset when the core exits', () => {
    expect(code).not.toContain('coreExited');
  });
});
