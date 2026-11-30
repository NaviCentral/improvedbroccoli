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
