import { describe, expect, it, vi } from 'vitest';
import type { Workspace } from '@improvedbroccoli/protocol';
import type { Timers } from '../data-port';
import type { Pending, WorkspaceReply } from '../data-client';
import { createWorkspaceSync, LOAD_RETRY_MS, SAVE_DELAY_MS } from './use-workspace';

class FakeTimers implements Timers {
  now = 0;
  private next = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();
  setTimeout(fn: () => void, ms: number): unknown {
    const h = this.next++;
    this.timers.set(h, { at: this.now + ms, fn });
    return h;
  }
  clearTimeout(h: unknown): void {
    this.timers.delete(h as number);
  }
  advance(ms: number): void {
    const to = this.now + ms;
    for (;;) {
      const due = [...this.timers.entries()].filter(([, t]) => t.at <= to).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.now = due[1].at;
      due[1].fn();
    }
    this.now = to;
  }
}

const ws = (...tickers: string[]): Workspace => ({
  version: 1,
  tabs: tickers.map((eventTicker) => ({ eventTicker, selectedMarket: null, view: 'yes' as const, interval: 15 as const })),
  active: tickers.length ? 0 : null,
});

function setup() {
  const timers = new FakeTimers();
  const loads: { resolve: (r: WorkspaceReply) => void; reject: (e: unknown) => void }[] = [];
  const saves: Workspace[] = [];
  const answers: (() => void)[] = [];
  let hold = false;
  const requests = {
    getWorkspace: (): Pending<WorkspaceReply> => {
      let resolve!: (r: WorkspaceReply) => void;
      let reject!: (e: unknown) => void;
      const promise = new Promise<WorkspaceReply>((a, b) => {
        resolve = a;
        reject = b;
      });
      loads.push({ resolve, reject });
      return { promise, cancel: () => {} };
    },
    saveWorkspace: (w: Workspace): Pending<void> => {
      saves.push(w);
      if (!hold) return { promise: Promise.resolve(), cancel: () => {} };
      return { promise: new Promise<void>((r) => answers.push(r)), cancel: () => {} };
    },
  };
  const onLoaded = vi.fn();
  const sync = createWorkspaceSync(requests, timers, onLoaded);
  return { timers, loads, saves, onLoaded, sync, answers, holdSaves: () => (hold = true) };
}
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('the workspace sync', () => {
  it('hands over what it loaded, and saves nothing before the load has answered', async () => {
    const { timers, loads, saves, onLoaded, sync } = setup();
    sync.start();
    sync.change(ws('KXA'));
    timers.advance(SAVE_DELAY_MS * 4);
    expect(saves).toEqual([]);
    loads[0]!.resolve({ workspace: ws('KXA', 'KXB') });
    await flush();
    expect(onLoaded).toHaveBeenCalledWith(ws('KXA', 'KXB'));
    timers.advance(SAVE_DELAY_MS * 4);
    expect(saves).toEqual([]);
  });

  it('saves SAVE_DELAY_MS after the last change, only the newest, and not what was just loaded', async () => {
    const { timers, loads, saves, sync } = setup();
    sync.start();
    loads[0]!.resolve({ workspace: ws('KXA') });
    await flush();
    sync.change(ws('KXA')); // the page's first report: the same as loaded
    timers.advance(SAVE_DELAY_MS);
    expect(saves).toEqual([]);
    sync.change(ws('KXA', 'KXB'));
    timers.advance(SAVE_DELAY_MS - 1);
    sync.change(ws('KXA', 'KXB', 'KXC'));
    timers.advance(SAVE_DELAY_MS - 1);
    expect(saves).toEqual([]);
    timers.advance(1);
    expect(saves).toEqual([ws('KXA', 'KXB', 'KXC')]);
  });

  it('asks again after a failed load, and a first start with no saved workspace saves nothing until a tab opens', async () => {
    const { timers, loads, saves, onLoaded, sync } = setup();
    sync.start();
    loads[0]!.reject(new Error('no-port'));
    await flush();
    expect(onLoaded).not.toHaveBeenCalled();
    timers.advance(LOAD_RETRY_MS);
    expect(loads).toHaveLength(2);
    loads[1]!.resolve({ workspace: null });
    await flush();
    expect(onLoaded).toHaveBeenCalledWith(null);
    sync.change({ version: 1, tabs: [], active: null });
    timers.advance(SAVE_DELAY_MS);
    expect(saves).toEqual([]);
    sync.change(ws('KXA'));
    timers.advance(SAVE_DELAY_MS);
    expect(saves).toEqual([ws('KXA')]);
  });

  it('flush sends a pending save at once, and the timer then sends nothing more', async () => {
    const { timers, loads, saves, sync } = setup();
    sync.start();
    loads[0]!.resolve({ workspace: ws('KXA') });
    await flush();
    sync.change(ws('KXA', 'KXB'));
    await sync.flush();
    expect(saves).toEqual([ws('KXA', 'KXB')]);
    timers.advance(SAVE_DELAY_MS * 2);
    expect(saves).toHaveLength(1);
  });

  it('flush also waits for a save already in flight', async () => {
    const { timers, loads, saves, sync, answers, holdSaves } = setup();
    sync.start();
    loads[0]!.resolve({ workspace: ws('KXA') });
    await flush();
    holdSaves();
    sync.change(ws('KXA', 'KXB'));
    timers.advance(SAVE_DELAY_MS); // the timer sent it; the core has not answered
    expect(saves).toHaveLength(1);
    let settled = false;
    void sync.flush().then(() => (settled = true));
    await flush();
    expect(settled).toBe(false);
    answers[0]!();
    await flush();
    expect(settled).toBe(true);
    expect(saves).toHaveLength(1);
  });

  it('flush with nothing pending sends nothing and settles', async () => {
    const { loads, saves, sync } = setup();
    sync.start();
    loads[0]!.resolve({ workspace: ws('KXA') });
    await flush();
    await sync.flush();
    sync.change(ws('KXA')); // the same as loaded
    await sync.flush();
    expect(saves).toEqual([]);
  });

  it('stops saving once stopped', async () => {
    const { timers, loads, saves, sync } = setup();
    sync.start();
    loads[0]!.resolve({ workspace: null });
    await flush();
    sync.change(ws('KXA'));
    sync.stop();
    timers.advance(SAVE_DELAY_MS * 2);
    expect(saves).toEqual([]);
  });
});
