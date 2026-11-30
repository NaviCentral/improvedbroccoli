import { describe, expect, it } from 'vitest';
import { HANDLE_SIZE_PX, HANDLE_TOL_PX, hitHandle, hitLine, hoverCursor, lineGrab } from './order-handles';
import type { OwnerLine } from './owner-lines';

const line = (key: string, price: number, tone: OwnerLine['tone'], orderKeys: string[] = [], elsewhere = false): OwnerLine => ({ key, price, tone, elsewhere, title: key, text: key, orderKeys });

// y = 200 − 2 × price on a 200 px pane, a price of 99 or more standing for a line off it.
const toY = (price: number): number | null => (price >= 99 ? null : 200 - 2 * price);

const ASK = line('ask|own|6000', 60, 'ask', ['c']); // y 80
const POS = line('position', 40, 'position'); // y 120
const BID = line('bid|own|2500', 25, 'bid', ['a', 'b']); // y 150
const OTHER = line('bid|elsewhere|2000', 20, 'bid', [], true); // y 160
const OFF = line('ask|own|9950', 99.5, 'ask', ['d']); // off the pane
const LINES = [OFF, ASK, POS, BID, OTHER];

const W = 600;
const LEFT = 2;
const RIGHT = LEFT + HANDLE_SIZE_PX;
const X = LEFT + HANDLE_SIZE_PX / 2;
const HALF = HANDLE_SIZE_PX / 2;

describe("grabbing an owner's line", () => {
  it('takes the nearest line within the tolerance, and none outside it', () => {
    expect(hitLine(152, LINES, toY)?.key).toBe(BID.key); // 2 px from the bid, 8 from the order placed elsewhere
    expect(hitLine(157, LINES, toY)?.key).toBe(OTHER.key);
    expect(hitLine(80 + HANDLE_TOL_PX, LINES, toY)?.key).toBe(ASK.key);
    expect(hitLine(80 + HANDLE_TOL_PX + 0.5, LINES, toY)).toBeNull();
    expect(hitLine(100, LINES, toY)).toBeNull();
    expect(hitLine(150, LINES, toY, 0)?.key).toBe(BID.key);
  });

  it('never takes a line off the pane', () => {
    expect(hitLine(1, [OFF], () => null)).toBeNull();
    expect(hitLine(1, LINES, toY)).toBeNull();
  });

  it('takes the first in the list on a tie', () => {
    expect(hitLine(155, LINES, toY, 5)?.key).toBe(BID.key); // 5 px from both
    expect(hitLine(155, [OTHER, BID], toY, 5)?.key).toBe(OTHER.key);
  });

  it("reaches 8 px each side of a line, so a press needn't land on it (the owner's note on the gate's run, 2026-11-29)", () => {
    expect(hitLine(80 + 7, [ASK], toY)?.key).toBe(ASK.key); // missed at the old 4 px
    expect(hitLine(80 - 8, [ASK], toY)?.key).toBe(ASK.key);
    expect(hitLine(80 - 8.5, [ASK], toY)).toBeNull();
  });
});

describe('what an armed press near a line grabs', () => {
  it('grabs nothing unarmed: every press off a box is then a click', () => {
    expect(lineGrab(150, LINES, toY, false)).toBeNull();
    expect(lineGrab(150, LINES, toY, 'yes' as unknown as boolean)).toBeNull();
  });

  it('grabs the nearest line of own orders in reach to drag it, even past a nearer line it can’t move', () => {
    expect(lineGrab(152, LINES, toY, true)).toEqual({ line: BID, movable: true });
    expect(lineGrab(80 + 7, LINES, toY, true)).toEqual({ line: ASK, movable: true });
    expect(lineGrab(158, LINES, toY, true)).toEqual({ line: BID, movable: true }); // 2 px from the order placed elsewhere, 8 from the bid
  });

  it('holds a line it can’t move, the position or an order placed elsewhere, when no own line is in reach: never a click', () => {
    expect(lineGrab(166, LINES, toY, true)).toEqual({ line: OTHER, movable: false });
    expect(lineGrab(127, LINES, toY, true)).toEqual({ line: POS, movable: false });
  });

  it('grabs nothing out of reach of every line, or of a line off the pane', () => {
    expect(lineGrab(100, LINES, toY, true)).toBeNull(); // 20 px from the ask and from the position
    expect(lineGrab(1, [OFF], () => null, true)).toBeNull();
  });
});

describe('the cursor says what a press would do', () => {
  it('is a pointer over a box, armed or not, the box before its line', () => {
    expect(hoverCursor(X, 150, W, LINES, toY, false)).toEqual({ id: `cancel:${BID.key}`, cursor: 'pointer' });
    expect(hoverCursor(X, 150, W, LINES, toY, true)).toEqual({ id: `cancel:${BID.key}`, cursor: 'pointer' });
    expect(hoverCursor(X, 120, W, LINES, toY, true)).toEqual({ id: 'close:position', cursor: 'pointer' });
  });

  it('is not-allowed where boxes overlap', () => {
    const atPos = line('bid|own|4000', 40, 'bid', ['f']);
    expect(hoverCursor(X, 120, W, [POS, atPos], toY, true)).toEqual({ id: 'overlap', cursor: 'not-allowed' });
  });

  it('armed, is up and down arrows in reach of a line a drag may move, and not-allowed in reach of one it may not', () => {
    const one = line('bid|own|2500', 25, 'bid', ['a']); // y 150, one own order
    expect(hoverCursor(300, 156, W, [OFF, ASK, POS, one, OTHER], toY, true)).toEqual({ id: `line:${one.key}`, cursor: 'ns-resize' });
    expect(hoverCursor(300, 80 - 8, W, LINES, toY, true)).toEqual({ id: `line:${ASK.key}`, cursor: 'ns-resize' });
    expect(hoverCursor(300, 125, W, LINES, toY, true)).toEqual({ id: 'line:position', cursor: 'not-allowed' });
    expect(hoverCursor(300, 166, W, LINES, toY, true)).toEqual({ id: `line:${OTHER.key}`, cursor: 'not-allowed' });
  });

  it('is not-allowed, not arrows, where a drag would be refused at release: a line merging several orders, or any while the account view is stale', () => {
    // The bid line at 25% merges two own orders ('a', 'b'): chart-intent refuses its drag (many-orders).
    expect(hoverCursor(300, 152, W, LINES, toY, true)).toEqual({ id: `line:${BID.key}`, cursor: 'not-allowed' });
    // The ask's one own order: arrows while fresh, not-allowed while stale (account-stale), or with the staleness not known.
    expect(hoverCursor(300, 80, W, LINES, toY, true, false)).toEqual({ id: `line:${ASK.key}`, cursor: 'ns-resize' });
    expect(hoverCursor(300, 80, W, LINES, toY, true, true)).toEqual({ id: `line:${ASK.key}`, cursor: 'not-allowed' });
    expect(hoverCursor(300, 80, W, LINES, toY, true, undefined as unknown as boolean)).toEqual({ id: `line:${ASK.key}`, cursor: 'ns-resize' });
    expect(hoverCursor(300, 80, W, LINES, toY, true, 'no' as unknown as boolean)).toEqual({ id: `line:${ASK.key}`, cursor: 'not-allowed' });
    // A box is still a box while stale: a cancel goes whatever the account view's state.
    expect(hoverCursor(X, 80, W, LINES, toY, true, true)).toEqual({ id: `cancel:${ASK.key}`, cursor: 'pointer' });
  });

  it("is the library's own elsewhere: unarmed off a box, or out of reach of every line", () => {
    expect(hoverCursor(300, 150, W, LINES, toY, false)).toBeNull();
    expect(hoverCursor(300, 100, W, LINES, toY, true)).toBeNull();
    expect(hoverCursor(300, 80 - 8.5, W, LINES, toY, true)).toBeNull();
  });
});

describe("the handles' boxes", () => {
  it('has a cancel box on a line of own orders, at the left edge (clear of the price labels), centred on the line', () => {
    expect(hitHandle(X, 150, W, LINES, toY, false)).toEqual({ kind: 'cancel', lineKey: BID.key });
    expect(hitHandle(X, 80, W, LINES, toY, true)).toEqual({ kind: 'cancel', lineKey: ASK.key });
    expect(hitHandle(LEFT - 40, 150, W, LINES, toY, false)).toBeNull(); // on the line, but not on its box
  });

  it('has none on a line of orders placed elsewhere', () => {
    expect(hitHandle(X, 160, W, [OTHER], toY, true)).toBeNull();
    expect(hitHandle(X, 160, W, [{ ...OTHER, orderKeys: ['x'] }], toY, true)).toBeNull();
  });

  it("has the position's Close only while armed", () => {
    expect(hitHandle(X, 120, W, LINES, toY, true)).toEqual({ kind: 'close', lineKey: 'position' });
    expect(hitHandle(X, 120, W, LINES, toY, false)).toBeNull();
  });

  it("counts the box's edges as inside and anything past them as outside", () => {
    const at = (x: number, y: number) => hitHandle(x, y, W, [BID], toY, false)?.kind ?? null;
    expect([at(LEFT, 150), at(RIGHT, 150), at(X, 150 - HALF), at(X, 150 + HALF)]).toEqual(['cancel', 'cancel', 'cancel', 'cancel']);
    expect([at(LEFT - 0.5, 150), at(RIGHT + 0.5, 150), at(X, 150 - HALF - 0.5), at(X, 150 + HALF + 0.5)]).toEqual([null, null, null, null]);
  });

  it('gives a line off the pane no box, and a line placed elsewhere none to overlap with', () => {
    expect(hitHandle(X, 156, W, LINES, toY, false)).toEqual({ kind: 'cancel', lineKey: BID.key }); // the line placed elsewhere has no box
    expect(hitHandle(X, 0, W, [OFF], toY, true)).toBeNull();
    expect(hitHandle(X, 1, W, [OFF], () => null, true)).toBeNull();
    // A line off the pane at the same y as a shown one (its toY null) adds no box.
    const offTwin = line('ask|own|5000', 50, 'ask', ['h']);
    const twinY = (price: number): number | null => (price === 50 ? null : toY(price));
    expect(hitHandle(X, 150, W, [BID, offTwin], twinY, true)).toEqual({ kind: 'cancel', lineKey: BID.key });
  });
});

describe('overlapping boxes act on none (fluffyfiesta\'s decision 29 point 2)', () => {
  const OVERLAP = { kind: 'overlap' };

  it("gives the position's Close and an order's cancel at the same price, armed, overlap, in either order", () => {
    const atPos = line('bid|own|4000', 40, 'bid', ['f']); // y 120, the position's own y
    expect(hitHandle(X, 120, W, [POS, atPos], toY, true)).toEqual(OVERLAP); // ownerLines puts the position first
    expect(hitHandle(X, 120, W, [atPos, POS], toY, true)).toEqual(OVERLAP);
    expect(hitHandle(X, 120 - HALF, W, [POS, atPos], toY, true)).toEqual(OVERLAP);
    expect(hitHandle(X, 120 + HALF, W, [POS, atPos], toY, true)).toEqual(OVERLAP);
    expect(hitHandle(X, 120, W, [...LINES, atPos], toY, true)).toEqual(OVERLAP);
  });

  it('unarmed, gives the order at the position\'s price its cancel alone, since the Close box is not shown', () => {
    const atPos = line('bid|own|4000', 40, 'bid', ['f']);
    expect(hitHandle(X, 120, W, [POS, atPos], toY, false)).toEqual({ kind: 'cancel', lineKey: atPos.key });
    expect(hitHandle(X, 120, W, [atPos, POS], toY, false)).toEqual({ kind: 'cancel', lineKey: atPos.key });
  });

  it('gives two own lines 10 px apart overlap in the shared band, and their own targets outside it', () => {
    const near = line('bid|own|2000', 20, 'bid', ['g']); // y 160: boxes 143–157 (the bid) and 153–167 share 153–157
    const at = (y: number) => hitHandle(X, y, W, [BID, near], toY, false);
    for (const y of [153, 155, 157]) expect(at(y), `y ${y}`).toEqual(OVERLAP);
    for (const y of [143, 150, 152.5]) expect(at(y), `y ${y}`).toEqual({ kind: 'cancel', lineKey: BID.key });
    for (const y of [157.5, 160, 167]) expect(at(y), `y ${y}`).toEqual({ kind: 'cancel', lineKey: near.key });
    expect([at(142.5), at(167.5)]).toEqual([null, null]);
    expect(hitHandle(LEFT - 0.5, 155, W, [BID, near], toY, false)).toBeNull(); // in the band, but left of the boxes
    expect(hitHandle(RIGHT + 0.5, 155, W, [BID, near], toY, false)).toBeNull();
  });

  it('gives overlap whatever the kinds: an ask and a bid, or a Close and an ask', () => {
    const ask = line('ask|own|2300', 23, 'ask', ['i']); // y 154
    expect(hitHandle(X, 152, W, [BID, ask], toY, false)).toEqual(OVERLAP);
    const askNearPos = line('ask|own|4300', 43, 'ask', ['j']); // y 114, 6 px above the position
    expect(hitHandle(X, 117, W, [POS, askNearPos], toY, true)).toEqual(OVERLAP);
    expect(hitHandle(X, 117, W, [POS, askNearPos], toY, false)).toEqual({ kind: 'cancel', lineKey: askNearPos.key });
  });
});
