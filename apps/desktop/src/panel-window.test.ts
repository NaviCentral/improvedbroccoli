/** The side panel's pop-out (decision 54): where it opens, and its state file read leniently and written whole. */
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CLOSED, PANEL_WINDOW_WIDTH, parsePanelWindowState, placePanel, readPanelWindowState, writePanelWindowState, type Rect } from './panel-window';

const LEFT: Rect = { x: 0, y: 0, width: 1920, height: 1040 };
const RIGHT: Rect = { x: 1920, y: 0, width: 1920, height: 1040 };

describe('placePanel', () => {
  it('opens a first pop-out on the screen the main window is not on, at its left edge and full height', () => {
    expect(placePanel(null, [LEFT, RIGHT], LEFT)).toEqual({ x: 1920, y: 0, width: PANEL_WINDOW_WIDTH, height: 1040 });
    expect(placePanel(null, [LEFT, RIGHT], RIGHT)).toEqual({ x: 0, y: 0, width: PANEL_WINDOW_WIDTH, height: 1040 });
  });

  it('with one screen, opens at its right edge', () => {
    expect(placePanel(null, [LEFT], LEFT)).toEqual({ x: 1920 - PANEL_WINDOW_WIDTH, y: 0, width: PANEL_WINDOW_WIDTH, height: 1040 });
  });

  it('opens where it was when enough of that is on a screen now, and not when its screen is gone', () => {
    const saved = { x: 2400, y: 100, width: 500, height: 800 };
    expect(placePanel(saved, [LEFT, RIGHT], LEFT)).toEqual(saved);
    expect(placePanel(saved, [LEFT], LEFT)).toEqual({ x: 1920 - PANEL_WINDOW_WIDTH, y: 0, width: PANEL_WINDOW_WIDTH, height: 1040 });
    // Only a sliver on the screen: placed afresh.
    expect(placePanel({ x: 1900, y: 0, width: 500, height: 800 }, [LEFT], LEFT).x).toBe(1920 - PANEL_WINDOW_WIDTH);
    // Most of it on the screen but its title bar above every screen, where it can't be grabbed: placed afresh.
    expect(placePanel({ x: 100, y: -300, width: 500, height: 800 }, [LEFT], LEFT).x).toBe(1920 - PANEL_WINDOW_WIDTH);
  });
});

describe('the state file', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it('reads anything it cannot use as closed with no bounds, and bounds it cannot use as none', () => {
    for (const text of [null, '', 'x', '[]', 'null', '{"version":2,"open":true}']) expect(parsePanelWindowState(text)).toEqual(CLOSED);
    expect(parsePanelWindowState('{"version":1,"open":true,"bounds":{"x":1,"y":2,"width":10,"height":500}}')).toEqual({ open: true, bounds: null });
    expect(parsePanelWindowState('{"version":1,"open":"yes","bounds":{"x":-1920,"y":0,"width":420,"height":1000}}')).toEqual({
      open: false,
      bounds: { x: -1920, y: 0, width: 420, height: 1000 },
    });
  });

  it('writes the state whole and reads it back; a missing file is closed', async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'improvedbroccoli-panel-'));
    const file = path.join(dir, 'panel-window.json');
    expect(await readPanelWindowState(file)).toEqual(CLOSED);
    const state = { open: true, bounds: { x: 1920, y: 0, width: 420, height: 1040 } };
    await writePanelWindowState(file, state, () => undefined);
    expect(await readPanelWindowState(file)).toEqual(state);
    expect(await readdir(dir)).toEqual(['panel-window.json']);
    await writeFile(file, '{oops');
    expect(await readPanelWindowState(file)).toEqual(CLOSED);
  });

  it('a write that fails is one fixed line, never a throw', async () => {
    const lines: string[] = [];
    await writePanelWindowState(path.join('X:\\no\\such\\folder', 'panel-window.json'), CLOSED, (l) => lines.push(l));
    expect(lines).toEqual(["the pop-out's place could not be saved"]);
  });
});
