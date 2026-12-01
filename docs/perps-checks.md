# The perps phase's production checks

The run sheets of the perps money path's production checks ([plan.md](plan.md), "The perps money path, in detail"; decision 32), newest
last. Each is approved by the owner with its exact orders and worst case before it runs (CLAUDE.md, "Production only"), and is recorded
under its own heading as results and log evidence only: the owner's balances, positions, fills and fee rates are account data and stay
out of the repo.

## Check R: the margin account's signed reads (read-only): passed on 2026-11-30

**What it shows** (decision 32's first check): with improvedbroccoli's read key, Kalshi answers the margin account's signed reads, and
whether margin is on for the account, its perps API tier, and whether decision 30's two markets have fee rates. It also shows whether
the margin feed's handshake is signed for the right path (`/trade-api/ws/v2/margin`, the general rule's; no page of Kalshi's gives it). **Read-only: no order,
no transfer, no cash moved. The worst case is $0.**

**Before:** the step's commit is pushed, and tara's copy is at it. improvedbroccoli's keys are set up on tara (they were, at the
cut-over's step 8 check).

**The steps,** on tara, in a new PowerShell window at `c:\Users\stebe\dev\improvedbroccoli`:
1. `Remove-Item Env:IMPROVEDBROCCOLI_SYNTHETIC -ErrorAction SilentlyContinue; $env:IMPROVEDBROCCOLI_FUNDING_FLOOR_MICRO = '0'; pnpm start:plain`.
   No SIMULATED KALSHI band; LATCHED and PRODUCTION ORDERS OFF, so nothing can be sent.
2. Within a few seconds of `live feed live: connected`, the window logs three lines:
   - `perps: margin is on for the account`, or `perps: margin is off for the account`;
   - `perps: the perps API tier is <tier> (<n> read and <m> write tokens a second)`;
   - `perps: fee rates are read for KXBTCPERP and KXETHPERP`, or `perps: no fee rate for <market>`.

   A read that failed says `... could not be read` instead.

   And the margin feed: `perps feed live: connected, the account channels are subscribed`. If it says `perps feed auth-failed: ...`
   instead, Kalshi refused its handshake: most likely the signed path is wrong, and the feed is built on another before any order.
   If neither comes within a minute, only `perps feed connecting: ...`, the connection was refused another way or dropped: report that
   too.
3. Close improvedbroccoli, then the PowerShell window.

**What to report back:** whether margin is on or off, whether the fee line names both markets, and whether the perps feed went live. Claude reads the window's log file for
the fixed `perps:` lines only.

**Afterwards:** the result goes under this heading. If margin is off, the phase stops there and goes back to the owner: nothing can be
traded until Kalshi turns margin on for the account.

**The run of 2026-11-30: passed.** Run by the owner on tara at 15:01 US Mountain. The owner: "margin on, fees for both, perps feed live".
The log (fixed phrases only; the tier word and buckets are left out here):
- `perps feed connecting: subscribing to the account channels`, then `perps feed live: connected, the account channels are subscribed`:
  **Kalshi accepted the margin feed's handshake signed for `/trade-api/ws/v2/margin`**, so the path is no longer unverified;
- `perps: margin is on for the account`;
- `perps: the perps API tier is …`: the tier and its buckets were read;
- `perps: fee rates are read for KXBTCPERP and KXETHPERP`.

Every read was signed with the read key alone: no order, no transfer, no cash moved.

## Check 5c-1: an order with no production switch: passed on 2026-12-01

**What it shows** (step 5c-1; decisions 41 and 43): with the production-orders switch gone, an order reaches Kalshi in production with
nothing turned on first, and its cancel goes as before. **The orders:** one 1-contract post-only YES bid at 1¢ on `KXNFLMVP-27-BPUR`
(23¢ / 24¢ at 15:56 UTC), fallback `KXNFLMVP-27-JBUR` (48¢ / 49¢), placed and cancelled. **Worst case:** a fill at 1¢ plus a 1¢ fee,
**$0.02**. Approved by the owner (72a). No cash moved: the floor was set to nothing for the run.

**The steps** are the checkpoint's ([checkpoints.md](checkpoints.md), "2026-12-01: production orders go with no switch").

**The run of 2026-12-01: passed.** Run by the owner on tara at about 09:13 US Mountain, on `KXNFLMVP-27-BPUR`. The owner: "the order
placing looks good". **The bid went at 14¢, not the 1¢ approved** (Ended today's row, seen in a later screenshot): the ticket fills in its
own far price, the midpoint less 10¢, and the run sheet didn't say to change it; the worst case was then 14¢ plus a 1¢ fee, $0.15, not
$0.02. It rested and was cancelled, so it cost nothing. Run sheets now name a price the ticket fills in by itself (CLAUDE.md, "Production
only"). The screen afterwards: no PRODUCTION ORDERS chip and no LATCHED; TRADING; no open orders, none placed elsewhere
and no positions; funding moved nothing; and under Ended today the bid's row, "Cancelled by improvedbroccoli" (it showed on the
panel's next read). The owner lifted the caps by hand during the run; the check didn't need it (a lift ends when the app quits).

## Check 5c-2: a press of the kill switch with no latch: passed on 2026-12-01

**What it shows** (step 5c-2; decisions 41 and 43): in production, a press of the kill switch cancels the app's resting order, triggers
and resets its order groups, and trading goes on with nothing to re-arm; the first start after the change makes the order groups anew in
their own file and resets them. **The orders:** two 1-contract post-only YES bids on `KXNFLMVP-27-BPUR` (22¢ / 23¢ at 17:30 UTC), fallback
`KXNFLMVP-27-JBUR` (48¢ / 49¢): one cancelled by the press, one placed after it and cancelled. **Worst case** as approved: two fills at 1¢
plus 1¢ fees, **$0.04** (at the ticket's own far price, about 13¢, it would have been about $0.28). No cash moved: the floor was set to
nothing for the run.

**The steps** are the checkpoint's ([checkpoints.md](checkpoints.md), "2026-12-01: the kill switch without a latch").

**The run of 2026-12-01: passed.** Run by the owner on tara, 11:21 to 11:28 US Mountain. The owner: "everything looks good". The app's
window: no LATCHED band, G0, G2 and G3 green, TRADING, and afterwards no open orders. The log file (its fixed lines only, read by Claude):
- 11:21, the start: `order groups: no saved file; starting with none`; a group made and saved on each of index 0, 2 and 3; `the start-up
  check found nothing that could have tripped a group`; `order group: reset at start-up (confirmed)` three times, and the feed's `reset`
  three times.
- 11:23: `gateway: an order was placed`; then the press: `kill switch pressed (button)`, `kill switch: stopping; cancelling the resting
  orders`, the sweep's `1 of improvedbroccoli's orders cancelled` with the feed's `an order update (canceled)`, `order group triggers: 3
  confirmed, 0 to retry`, `every order group is triggered`, the core's `triggered while stopping (the kill switch's trigger)` for index 0, 2
  and 3 (Kalshi's own trigger messages, rightly not taken as a trip), `kill switch: sweep: nothing of improvedbroccoli's rests`, `order
  group resets: 3 confirmed, 0 to retry`, `kill switch: done; 3 order group(s) reset; trading goes on`, `the press is over; orders go
  again`, and the feed's `reset` three times.
- 11:24: `gateway: an order was placed` and the feed's `resting`: the reset groups take orders, with nothing re-armed. 11:28: `gateway: an
  order was canceled` and the feed's `canceled`.

The bids' price isn't in the log; whether they went at 1¢ or the ticket's own price is in the app's Ended today. The three groups made
before the change stay on Kalshi, reset and empty.
