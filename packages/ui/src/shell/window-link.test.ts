/** The link between the main window and the side panel's pop-out (decision 54): what it carries, what it drops, and never to the sender. */
import { describe, expect, it } from 'vitest';
import { initialWorkspace } from '../workspace/workspace-model';
import { createWindowLink, readLinkMessage, type ChannelLike, type LinkMessage } from './window-link';

/** Two windows' channels on one bus: what one posts, the other hears (never itself), as BroadcastChannel does. */
function bus() {
  const all: Array<ChannelLike & { closed: boolean }> = [];
  return (): ChannelLike => {
    const ch: ChannelLike & { closed: boolean } = {
      onmessage: null,
      closed: false,
      postMessage(message: unknown) {
        for (const other of all) if (other !== ch && !other.closed) other.onmessage?.({ data: structuredClone(message) });
      },
      close() {
        ch.closed = true;
      },
    };
    all.push(ch);
    return ch;
  };
}

describe('the window link', () => {
  it("carries the workspace, the pop-out's ask and opens, the close times and the settings nudge to the other window, and never to the sender", () => {
    const make = bus();
    const main = createWindowLink(make)!;
    const panel = createWindowLink(make)!;
    const mainHeard: LinkMessage[] = [];
    const panelHeard: LinkMessage[] = [];
    main.listen((m) => mainHeard.push(m));
    const off = panel.listen((m) => panelHeard.push(m));
    const ws = initialWorkspace(null);
    panel.post({ kind: 'ask' });
    panel.post({ kind: 'open', open: { what: 'perp', ticker: 'KXBTCPERP', override: false } });
    main.post({ kind: 'workspace', ws });
    main.post({ kind: 'closes', closes: [['KXEVENT-26', 1_800_000_000_000], ['KXOTHER-26', null]] });
    main.post({ kind: 'settings' });
    expect(mainHeard).toEqual([{ kind: 'ask' }, { kind: 'open', open: { what: 'perp', ticker: 'KXBTCPERP', override: false } }]);
    expect(panelHeard.map((m) => m.kind)).toEqual(['workspace', 'closes', 'settings']);
    off();
    main.post({ kind: 'settings' });
    expect(panelHeard).toHaveLength(3);
  });

  it("drops what is not one of its messages, and a message whose parts haven't their shape", () => {
    const ws = initialWorkspace(null);
    for (const data of [
      null,
      'ask',
      { kind: 'other' },
      { kind: 'workspace' },
      { kind: 'workspace', ws: { ...ws, tabs: 'x' } },
      { kind: 'workspace', ws: { ...ws, seq: 1.5 } },
      { kind: 'open', open: { what: 'order', ticker: 'X', override: false } },
      { kind: 'open', open: { what: 'perp', ticker: '', override: false } },
      { kind: 'open', open: { what: 'series-event', eventTicker: 'E', market: 7, title: '', override: true } },
      { kind: 'closes', closes: [['X', 1.5]] },
      { kind: 'closes', closes: 'x' },
    ]) {
      expect(readLinkMessage(data)).toBeNull();
    }
    expect(readLinkMessage({ kind: 'workspace', ws })).toEqual({ kind: 'workspace', ws });
    expect(readLinkMessage({ kind: 'open', open: { what: 'series-event', eventTicker: 'E', market: null, title: 'T', override: true } })).not.toBeNull();
  });

  it('is null where there is no channel, so the window works alone', () => {
    expect(
      createWindowLink(() => {
        throw new Error('no BroadcastChannel');
      }),
    ).toBeNull();
  });
});
