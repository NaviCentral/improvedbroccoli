"""Mutation checks for orders from the chart (plan step 6; fluffyfiesta's decision 29 point 2, fluffyfiesta's decisions 26 point 5 and 30): each entry changes one thing, and the named tests must then fail.

Covers the pure module that turns a chart action into an order intent (packages/ui/src/ticket/chart-intent.ts; test: chart-intent.test.ts), the One-click
arm (packages/ui/src/ticket/one-click.ts; test: one-click.test.ts) and the ticket controller's armed click (`oneClickPlace` in
packages/ui/src/ticket/TicketPanel.tsx; test: TicketPanel.test.tsx). The rules are fluffyfiesta's decision 29 point 2's. What the entries aim at, one money rule each:
- a click: below the market it buys YES at the YES price, above it buys NO at $1 less (never a sell, never an order that crosses the book it was read
  against), its price rounded away from the market, a click inside the spread refused, and only an armed click places (unarmed, it fills the ticket);
- the NO view mirrored into YES terms, so a NO price is never read as YES (fluffyfiesta's decision 30's concern, for the click as for the move);
- a drag: armed only, refused when it would trade at once (to the opposite best price or through it), when its line merges several orders, and when
  the account view is stale;
- the arm: it never arms under a stop, and a stop disarms it;
- the armed click: sent only after a clean preview that says it would not fill at once, with the toggle unchanged.

Not entries, on purpose (another guard covers the same case, or no test could see a difference):
- the refusals' order among themselves and their texts (display: each refusal sends nothing whichever comes first);
- `snapPrice`'s band arithmetic beyond the direction (whole cents only in step 6, `CENT_GRID`; the gateway's off-grid check stands behind it);
- the drag's `pastEdge` and grid refusals (the gateway refuses a price off its grid; a 1c or 99c move is a legal resting price);
- the cancel's and the Close's armed rules: a cancel only ever reduces what rests (fluffyfiesta's decision 29 point 2), and the chart's Close goes through the
  controller's `closeFromChart` and the one-action Close, whose guards have their own entries (mutate-ticket-press.py, mutate-one-action-close.py);
- `oneClickPlace`'s second `sendAllowed` after the preview (the in-flight guard and the gateway's identical-order rule both stand behind it).

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
C = 'packages/ui/src/ticket/chart-intent.ts'
TC = 'packages/ui/src/ticket/chart-intent.test.ts'
O = 'packages/ui/src/ticket/one-click.ts'
TO = 'packages/ui/src/ticket/one-click.test.ts'
P = 'packages/ui/src/ticket/TicketPanel.tsx'
TP = 'packages/ui/src/ticket/TicketPanel.test.tsx'

TOWARD = "  const toward: 'down' | 'up' | null = units <= book.bid + TOL ? 'down' : units >= book.ask - TOL ? 'up' : null;"
CLICK_SNAP = "  const snapped = snapPrice(yes, toward, ctx.grid);\n  if (snapped === null) return refuse('off-grid');"
DRAG_HEAD = "function drag(a: { lineKey: string; to: number }, ctx: ChartContext): ChartIntent {\n"
DRAG_ARMED = "  if (ctx.armed !== true) return refuse('not-armed');\n"
CROSSES = "  if (toward === 'down' ? snapped >= book.ask : snapped <= book.bid) return refuse('crosses');"

GROUPS = {
    'click': 'a click buys YES below the market and NO above it, at a price rounded away from the market, never inside the spread, and places only when armed',
    'view': 'the NO view is mirrored into YES terms: a NO price is never read as a YES one',
    'drag': 'a drag moves only while armed, never to or through the opposite best price, never a merged line, never from a stale account view',
    'arm': 'One-click never arms under a stop, and a stop disarms it',
    'armed': 'an armed click sends only after a clean preview that says it would not fill at once, with the toggle unchanged',
}

M = [
 # ---- the click
 ('click: a click below the market buys NO and one above it buys YES', C, "  const side: 'yes' | 'no' = toward === 'down' ? 'yes' : 'no';", "  const side: 'yes' | 'no' = toward === 'down' ? 'no' : 'yes';", [TC]),
 ('click: the price is rounded toward the market', C, CLICK_SNAP, CLICK_SNAP.replace("snapPrice(yes, toward, ctx.grid)", "snapPrice(yes, toward === 'down' ? 'up' : 'down', ctx.grid)"), [TC]),
 ('click: a click inside the spread is an offer', C, TOWARD, "  const toward: 'down' | 'up' | null = units <= book.bid + TOL ? 'down' : 'up';", [TC]),
 ('click: an unarmed click places', C, "  if (ctx.armed !== true) return { kind: 'fill', fill: { ticker, side, price } };\n", "", [TC]),
 ('click: a NO buy is sent at the YES price', C, "  const price = side === 'yes' ? snapped : UNITS - snapped;", "  const price = snapped;", [TC]),
 ('click: an unarmed ladder or grid cell click places', C, "  if (ctx.armed !== true) return { kind: 'fill', fill: { ticker: fill.ticker, side: fill.side, price: fill.price } };\n", "", [TC]),
 # ---- the NO view
 ('view: the NO view is not mirrored', C, "  if (view === 'no') return 100 - p;", "  if (view === 'no') return p;", [TC]),
 # ---- the drag
 ('drag: a drag moves an order unarmed', C, DRAG_HEAD + DRAG_ARMED, DRAG_HEAD, [TC]),
 ('drag: a drag to the opposite best price is sent', C, CROSSES, "  if (toward === 'down' ? snapped > book.ask : snapped < book.bid) return refuse('crosses');", [TC]),
 ('drag: a merged line is moved', C, "  if (keys.length > 1) return refuse('many-orders');\n", "", [TC]),
 ('drag: a stale account view is used', C, "  if (ctx.ownerStale !== false) return refuse('account-stale');\n", "", [TC]),
 # ---- the arm
 ('arm: it arms under a stop', O, "  set(Array.isArray(blocks) && blocks.length === 0);", "  set(Array.isArray(blocks));", [TO]),
 ('arm: a stop does not disarm it', O, "  if (!Array.isArray(blocks) || blocks.length > 0) set(false);", "  if (!Array.isArray(blocks)) set(false);", [TO]),
 # ---- the armed click
 ('armed: a preview that does not say it would not fill at once is sent', P, "        preview.wouldCross === false &&\n", "", [TP]),
 ('armed: a click whose toggle changed during its preview is sent', P, "        summaryView({ ok: true, intent }, fresh, postOnly).canSend &&\n        this.postOnlyOn === postOnly;", "        summaryView({ ok: true, intent }, fresh, postOnly).canSend;", [TP]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
