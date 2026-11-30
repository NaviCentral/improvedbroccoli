import { afterEach, describe, expect, it, vi } from 'vitest';
import { withAlpha } from './theme';

describe('withAlpha', () => {
  it('puts the alpha on a #rrggbb colour', () => {
    expect(withAlpha('#2962ff', 0.22)).not.toBe('#2962ff');
    expect(withAlpha('#2962ff', 0.22)).not.toBe(withAlpha('#2962ff', 0.5));
  });

  it('gives a #rgb colour, as the packaged build shortens a token, the same alpha as its #rrggbb form', () => {
    expect(withAlpha('#000', 0.22)).toBe(withAlpha('#000000', 0.22));
    expect(withAlpha('#2af', 0.5)).toBe(withAlpha('#22aaff', 0.5));
  });
});

describe('startTheme', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  /** A window that keeps what is written on its root element, and a settings source the test changes by hand. */
  function fakeWindow() {
    return { document: { documentElement: { dataset: {} as Record<string, string> } } };
  }
  function fakeSource(initial: string) {
    let current = initial;
    const listeners = new Set<() => void>();
    return {
      ensureLoaded: vi.fn(),
      getSnapshot: () => ({ settings: { upDownColors: current } }),
      subscribe: (l: () => void) => {
        listeners.add(l);
        return () => void listeners.delete(l);
      },
      change(next: string) {
        current = next;
        for (const l of [...listeners]) l();
      },
    };
  }

  it("marks the first window with the source's setting, has the settings loaded once, and follows a change into every open window and the listeners", async () => {
    vi.resetModules();
    const main = fakeWindow();
    const second = fakeWindow();
    vi.stubGlobal('window', main);
    const theme = await import('./theme');
    const source = fakeSource('green-red');
    const heard = vi.fn();
    theme.subscribeTheme(heard);

    theme.startTheme(source as never);
    expect(main.document.documentElement.dataset.improvedbroccoliUpdown).toBe('green-red');
    expect(source.ensureLoaded).toHaveBeenCalledTimes(1);
    expect(heard).not.toHaveBeenCalled(); // the setting is the default: nothing changed

    theme.themeWindow(second as never);
    expect(second.document.documentElement.dataset.improvedbroccoliUpdown).toBe('green-red');

    source.change('blue-orange');
    expect(main.document.documentElement.dataset.improvedbroccoliUpdown).toBe('blue-orange');
    expect(second.document.documentElement.dataset.improvedbroccoliUpdown).toBe('blue-orange');
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("marks the first window with a setting that is not the default from the start, and tells the listeners", async () => {
    vi.resetModules();
    const main = fakeWindow();
    vi.stubGlobal('window', main);
    const theme = await import('./theme');
    const heard = vi.fn();
    theme.subscribeTheme(heard);
    theme.startTheme(fakeSource('blue-orange') as never);
    expect(main.document.documentElement.dataset.improvedbroccoliUpdown).toBe('blue-orange');
    expect(heard).toHaveBeenCalledTimes(1);
  });
});
