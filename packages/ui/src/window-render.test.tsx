import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CoreApi, CoreState, Environment, KillSwitchState } from '@improvedbroccoli/protocol';
import { App, FEED_STYLE, FeedBand } from './App';
import { HotkeyNote } from './KillSwitch';
import type { FeedTone } from './feed-marker';

// The page's tabs read client-only stores that a server render can't paint, and what this file checks is the window around them
// (the header's markers), so the page is stood in for by an empty one. Playwright covers the page.
vi.mock('./shell/PageShell', () => ({ PageShell: () => null }));

// The page reads `window.improvedbroccoli` once, so each test puts a fake bridge on a stand-in `window` and renders the whole page to a string
// (effects don't run in a server render: this shows the first paint, which is what carries the markers).
const g = globalThis as { window?: unknown };

function core(environment: unknown, extra: Partial<CoreApi> = {}): unknown {
  return { environment, synthetic: false, state: async (): Promise<CoreState> => 'ready', onState: () => () => {}, ...extra };
}

function render(improvedbroccoli: unknown): string {
  g.window = { improvedbroccoli };
  return renderToStaticMarkup(<App />);
}

afterEach(() => {
  delete g.window;
});

describe('the window', () => {
  it('shows no environment marker in production, the only environment (Kenning\'s decision 50), and no production-orders chip (decision 43)', () => {
    const html = render({ core: core('production' satisfies Environment) });
    expect(html).not.toContain('PRODUCTION ORDERS');
    expect(html).not.toContain('Production orders');
    expect(html).not.toContain('Environment:');
    expect(html).not.toContain('DEMO');
  });

  it('shows no marker at all when the bridge failed, or its environment is not one it knows', () => {
    for (const improvedbroccoli of [undefined, null, {}, { core: core('staging') }, { core: core('demo') }, { core: core(undefined) }]) {
      const html = render(improvedbroccoli);
      expect(html).not.toContain('DEMO');
      expect(html).not.toContain('PRODUCTION');
      expect(html).not.toContain('Environment:');
    }
  });

  it('keeps the markers together in one status line, first in order and drawn below the panels, in a window that never scrolls', () => {
    const html = render({ core: core('production') });
    expect(html).toMatch(/^<div style="height:100vh;display:flex;flex-direction:column;overflow:clip">/);
    const line = html.indexOf('<footer data-improvedbroccoli-status=""');
    expect(html.slice(line)).toMatch(/^<footer data-improvedbroccoli-status="" style="order:2;[\s\S]*<main style="order:1;/);
    const status = html.slice(line);
    // The feed first, at the far left; the kill switch and the keys after it, all in the line.
    for (const label of ['KILL SWITCH', 'aria-label="Keys: ', 'aria-label="Live feed: ']) expect(status).toContain(label);
    expect(status.indexOf('aria-label="Live feed: ')).toBeLessThan(status.indexOf('aria-label="Kill switch: '));
  });

  it('shows the simulated band when the core says the Kalshi is simulated', () => {
    expect(render({ core: core('production', { synthetic: true }) })).toContain('SIMULATED KALSHI');
    expect(render({ core: core('production') })).not.toContain('SIMULATED KALSHI');
  });

  it('shows the kill switch button and an unknown state on the first paint, when the bridge has a kill switch, with no latch and no Re-arm (decisions 41 and 43)', () => {
    const killSwitch = { state: async () => null, onState: () => () => {}, press: async () => true };
    const html = render({ core: core('production'), killSwitch });
    expect(html).toContain('KILL SWITCH');
    expect(html).toContain('aria-label="Kill switch: KILL SWITCH STATUS UNKNOWN"');
    expect(html).not.toContain('Re-arm');
    expect(html).not.toMatch(/LATCH/i);
    expect(html).not.toContain('STOPPING');
  });

  it('shows the button and KILL SWITCH STATUS UNKNOWN when the bridge has no kill switch, or a malformed one', () => {
    for (const killSwitch of [undefined, null, 'x', {}, { state: async () => null, onState: () => () => {}, press: 'no' }]) {
      const html = render({ core: core('production'), killSwitch });
      expect(html).toContain('KILL SWITCH');
      expect(html).toContain('aria-label="Kill switch: KILL SWITCH STATUS UNKNOWN"');
      expect(html).not.toContain('Re-arm');
      expect(html).not.toMatch(/LATCH/i);
    }
  });

  it('puts the KILL SWITCH button at the far right of the line, so it never moves when a marker appears', () => {
    const html = render({ core: core('production') });
    expect(html).toMatch(/<div data-improvedbroccoli-kill-switch="" style="order:99;margin-left:auto;[^"]*">[\s\S]*>KILL SWITCH</);
    expect(html.indexOf('aria-label="Kill switch: KILL SWITCH STATUS UNKNOWN"')).toBeLessThan(html.indexOf('>KILL SWITCH<'));
  });

  it('shows no LIVE feed on the first paint, with no feed message and the core not yet heard from', () => {
    const html = render({ core: core('production') });
    expect(html).toContain('aria-label="Live feed: WAITING FOR THE CORE"');
    expect(html).not.toContain('aria-label="Live feed: LIVE"');
  });
});

// Effects do not run in a server render, so the page's own first paint has no core state and no feed message. The band is shown
// here with the inputs the page gives it once they have arrived.
describe('the live feed band', () => {
  const band = (feed: { state: string; detail: string } | null, coreState: CoreState | null): string =>
    renderToStaticMarkup(<FeedBand feed={feed} coreState={coreState} />);

  it('shows NO LIVE FEED when the core is ready and no feed message has come', () => {
    const html = band(null, 'ready');
    expect(html).toContain('NO LIVE FEED');
    expect(html).toContain('aria-label="Live feed: NO LIVE FEED, no word from the core"');
  });

  it('shows LIVE after a live feed message', () => {
    const html = band({ state: 'live', detail: 'Connected.' }, 'ready');
    expect(html).toContain('aria-label="Live feed: LIVE"');
    expect(html).not.toContain('NO LIVE FEED');
  });

  it('shows FEED REFUSED, and the reason for no key', () => {
    expect(band({ state: 'auth-failed', detail: 'd' }, 'ready')).toContain('FEED REFUSED');
    expect(band({ state: 'no-key', detail: 'd' }, 'ready')).toContain('no read key');
  });

  it('is never LIVE while the core restarts, whatever the feed last said', () => {
    expect(band({ state: 'live', detail: 'Connected.' }, 'restarting')).not.toContain('aria-label="Live feed: LIVE"');
  });

  it('says what to do after a refusal, in visible text and in the label', () => {
    const html = band({ state: 'auth-failed', detail: 'd' }, 'ready');
    expect(html).toContain('· refused by Kalshi');
    expect(html).toContain('· check the PC&#x27;s clock');
    expect(html).toContain('aria-label="Live feed: FEED REFUSED, refused by Kalshi, check the PC&#x27;s clock"');
  });

  it("shows the core's own detail as the tooltip only for a ready core's feed message", () => {
    expect(band({ state: 'reconnecting', detail: 'Dropped: timeout.' }, 'ready')).toContain('title="Dropped: timeout."');
    expect(band({ state: 'reconnecting', detail: 'Dropped: timeout.' }, 'restarting')).not.toContain('title=');
    expect(band({ state: 'reconnecting', detail: 'Dropped: timeout.' }, 'gave-up')).not.toContain('title=');
    expect(band(null, 'ready')).not.toContain('title=');
  });

  it('does not speak every change aloud', () => {
    expect(band(null, 'ready')).toContain('aria-live="off"');
  });

  it('gives each of the five tones its own look, and the band uses the look of its tone', () => {
    const tones: FeedTone[] = ['live', 'wait', 'neutral', 'warn', 'bad'];
    expect(Object.keys(FEED_STYLE).sort()).toEqual([...tones].sort());
    expect(new Set(tones.map((t) => FEED_STYLE[t].background)).size).toBe(tones.length);
    // The inputs that give each tone, shown on the band: its background colour is the tone's.
    const inputs: [FeedTone, { state: string; detail: string } | null, CoreState | null][] = [
      ['live', { state: 'live', detail: 'd' }, 'ready'],
      ['wait', { state: 'connecting', detail: 'd' }, 'ready'],
      ['neutral', { state: 'no-key', detail: 'd' }, 'ready'],
      ['warn', { state: 'stopped', detail: 'd' }, 'ready'],
      ['bad', { state: 'auth-failed', detail: 'd' }, 'ready'],
    ];
    for (const [tone, feed, core] of inputs) {
      expect(band(feed, core)).toContain(`background:${FEED_STYLE[tone].background}`);
    }
  });
});

// The page's first paint has no kill switch state (effects don't run in a server render), so the amber hotkey note can't show in the whole page.
// The note is rendered here by its own part with the state main would give, and a source pin shows the bar uses that part with the state it follows.
describe('the hotkey note', () => {
  const st = (over: Partial<KillSwitchState> = {}): KillSwitchState => ({ stopping: false, ...over });
  const note = (state: KillSwitchState | null): string => renderToStaticMarkup(<HotkeyNote state={state} />);

  it('shows the warning as an alert, in amber, while the hotkey is unavailable', () => {
    const html = note(st({ hotkey: 'unavailable' }));
    expect(html).toContain('role="alert"');
    expect(html).toContain('color:#e8c766');
    expect(html).toContain('The kill switch hotkey Ctrl+Alt+Shift+J is unavailable: another program holds it. Use the KILL SWITCH button or the tray.');
  });

  it('shows nothing for a registered hotkey, one not known yet, or no state', () => {
    expect(note(st({ hotkey: 'registered' }))).toBe('');
    expect(note(st())).toBe('');
    expect(note(null)).toBe('');
  });

  it('is in the kill switch bar, given the state the bar follows', () => {
    // The ui package has no Node types, so the file system comes from the running Node by its built-in lookup.
    const node = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
    const fs = node?.getBuiltinModule?.('node:fs') as { readFileSync(url: URL, encoding: 'utf8'): string } | undefined;
    const source = fs?.readFileSync(new URL('./KillSwitch.tsx', import.meta.url), 'utf8') ?? '';
    expect(source).toContain('        <HotkeyNote state={state} />');
  });
});
