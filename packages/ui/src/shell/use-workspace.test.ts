import { describe, expect, it, vi } from 'vitest';
import type { PerpHit, Workspace } from '@improvedbroccoli/protocol';
import type { Timers } from '../data-port';
import type { Pending, WorkspaceReply } from '../data-client';
import { close, initialWorkspace, pick, select, setPanel, type WorkspaceState } from '../workspace/workspace-model';
import { createWorkspaceSync, freshStart, LOAD_RETRY_MS, SAVE_DELAY_MS } from './use-workspace';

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
    expect(onLoaded).toHaveBeenCalledWith(ws('KXA', 'KXB'), false);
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
    expect(onLoaded).toHaveBeenCalledWith(null, true);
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

  it('tells a fresh start only when no workspace was ever saved: not for a saved one, empty or not, nor for a damaged file that started empty', async () => {
    const answers: [WorkspaceReply, boolean][] = [
      [{ workspace: null }, true],
      [{ workspace: { version: 1, tabs: [], active: null } }, false],
      [{ workspace: ws('KXA'), notice: 'restored-from-backup' }, false],
      [{ workspace: null, notice: 'started-empty' }, false],
    ];
    for (const [reply, fresh] of answers) {
      const { loads, onLoaded, sync } = setup();
      sync.start();
      loads[0]!.resolve(reply);
      await flush();
      expect(onLoaded).toHaveBeenCalledWith(reply.workspace, fresh);
    }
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

describe('the fresh start (decision 54\'s 168a)', () => {
  const perp = (ticker: string, status: PerpHit['status'] = 'active'): PerpHit => ({ ticker, title: `0.01 ${ticker}`, assetClass: 'Crypto', status });
  const LIST = [perp('KXAPERP'), perp('KXBPERP'), perp('KXCPERP', 'inactive')];
  const loaded = initialWorkspace(null);
  const decide = (o: { fresh?: boolean; now?: WorkspaceState; perps?: readonly PerpHit[] | null } = {}) =>
    freshStart({ fresh: o.fresh ?? true, loadedSeq: loaded.seq, now: o.now ?? loaded, perps: o.perps === undefined ? LIST : o.perps });
  const inView = (w: WorkspaceState) => w.tabs.find((t) => t.id === w.activeId);

  it('opens the first active perp of the list in a new tab, in view, as a search pick of it would', () => {
    const next = decide();
    expect(next).not.toBeNull();
    expect(next!.tabs.map((t) => [t.kind, t.perpTicker])).toEqual([['account', null], ['perp', 'KXAPERP']]);
    expect(inView(next!)).toMatchObject({ kind: 'perp', perpTicker: 'KXAPERP' });
    expect(next).toEqual(pick(loaded, { perpTicker: 'KXAPERP' }, 'replace', false, () => null).ws);
  });

  it('skips the perps that are not active, whatever their place in the list', () => {
    expect(inView(decide({ perps: [perp('KXZPERP', 'inactive'), perp('KXYPERP', 'finalized'), perp('KXBPERP')] })!)?.perpTicker).toBe('KXBPERP');
  });

  it('leaves the page as it is for a list that failed, is empty or holds no active perp', () => {
    expect(decide({ perps: null })).toBeNull();
    expect(decide({ perps: [] })).toBeNull();
    expect(decide({ perps: [perp('KXCPERP', 'inactive'), perp('KXDPERP', 'finalized')] })).toBeNull();
  });

  it('never acts when a workspace was saved', () => {
    expect(decide({ fresh: false })).toBeNull();
  });

  it('never acts once the owner has opened or picked a tab since the load, even one closed again, or the Account tab itself', () => {
    const opened = pick(loaded, { eventTicker: 'KXEVT', market: null }, 'replace', false, () => null).ws;
    expect(decide({ now: opened })).toBeNull();
    expect(decide({ now: pick(loaded, { perpTicker: 'KXBPERP' }, 'replace', false, () => null).ws })).toBeNull();
    expect(decide({ now: close(opened, opened.activeId) })).toBeNull();
    expect(decide({ now: select(loaded, loaded.activeId) })).toBeNull();
  });

  it('still acts after a change that opens no tab (the side panel)', () => {
    const changed = setPanel(loaded, { ...loaded.panel });
    expect(changed).not.toBe(loaded);
    expect(inView(decide({ now: changed })!)?.perpTicker).toBe('KXAPERP');
  });
});
