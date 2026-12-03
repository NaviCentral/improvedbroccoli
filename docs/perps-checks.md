# The perps phase's production checks

*History (decision 53, 2026-12-02). This describes the production checks of the perps money path (the margin reads, an order with no switch and a press with no latch, the first perps orders, the app's subaccount and Kalshi's cross stop), run on code that improvedbroccoli built and cut on 2026-12-02 when it stopped placing orders (docs/decisions.md, decision 53; docs/plan.md, "The cut"). Nothing in it is in the code now, apart from check R's signed margin account reads (`kalshi/margin-account.ts`) and the margin private feed; the facts the checks found about Kalshi stand. It is kept as the record of what was built and checked.*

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

## Check 5e-3: decision 32's minimum-quantity check, the first perps order: under way

**What it shows** (step 5e-3; decisions 32, 33, 38, 45 and 46): from the small perps ticket, a minimum-quantity long take on isolated
margin with a Kalshi-held stop, then the owner's Close. It settles how an API order opens an isolated position, that Kalshi takes the
stop on it, and that a close sent with no subaccount reaches it; the rest of decision 32's list waits for step 6's check (decision 46).
The first start with the perps side makes the app's margin group (the owner's 103a).

**The orders** (approved by the owner, 113a), on `KXETHPERP` (bid $1.6603 / ask $1.6604 at 01:45 UTC, active, no halts), fallback
`KXBTCPERP`:
1. A take: Long 1 contract, immediate-or-cancel, a limit of the best ask plus at most 0.2% on the $0.0001 tick (given at the time:
   $1.6620), with Kalshi's stop-loss at $1.6100 (a bracket with no take-profit).
2. The Close: a reduce-only immediate-or-cancel sell of the app's position, at up to 1% under the best bid.

**Worst case:** about $0.08 at the stop (up to $0.052 to it, plus about $0.01 in fees each side); about $0.04 closed by hand. In a gap
past the stop, isolated margin bounds the loss at the position's margin (about $0.40); whether a gap can lose more is unverified, and
the whole position is $1.66. The perps limits stay as they are, each far above the check. A press of the kill switch cancels no perps
order before step 6; with takes only, nothing of the app's rests.

**The steps:** start the app (`Remove-Item Env:IMPROVEDBROCCOLI_SYNTHETIC -ErrorAction SilentlyContinue;
$env:IMPROVEDBROCCOLI_FUNDING_FLOOR_MICRO = '0'; pnpm start:plain`), open the ETH perp tab, type 1, the limit and 1.6100 with Long
pressed, press Take; then press Close. In the app: "Placed: 1 filled, 0 resting", "+1 contracts, isolated"; then "Closed:
improvedbroccoli's position is flat", "No position". In the log: `a take was placed`, `an entry filled; setting its stop`, `the stop is
active`, `the position is on isolated margin`; then `a close begins; cancelling the resting entries first`, `a close filled whole`, `the
position is flat; the close ends`.

**The first try, 2026-12-01 at 18:46 US Mountain (01:46 UTC): refused, nothing placed.** The start went as the run sheet says (the log:
`margin group: main holds none; one is made`, the group created and saved, `perps start-up: done; no resting order of the app's is left`,
`perps feed live`). The take was refused by Kalshi: `perps order create: refused (400, other)`, and the ticket showed "Not placed:
other". Every field of the request matches Kalshi's spec, and the client knows every 400 code Kalshi documents, so the code was one it
doesn't map, and the line named none. The owner's 114a: the client now names Kalshi's own code when it is a plain word, and the take is
tried once more with the same fields.

**The second try, 2026-12-01 at 18:59 US Mountain (01:59 UTC): refused, nothing placed.** After a restart onto 5e-3's commit the start
went as the run sheet says (the held margin group checked once the keys came: `Kalshi still has the group main holds`; `perps start-up:
done`). The take was refused by Kalshi, now named: `perps order create: refused (400, other, Kalshi's code available_balance_too_low)`.
The margin balance didn't cover the order's margin: the run sheet's first step, cash moved to the margin balance by hand (decision 31),
hadn't been done. On Kalshi's site it is **Transfer, from Predictions to Investments**, in the general transfer area (not the shard
transfer area); it moves cash between the two accounts' primary subaccounts (the API's names: the Predictions and Perps accounts). Kalshi documents `insufficient_balance` for this case, not `available_balance_too_low`
(docs/kalshi-facts.md).

**The third try, 2026-12-01 at 19:31 US Mountain (02:31 UTC), after $5 moved to the margin balance by hand: the take filled; Kalshi
refused its stop; the gateway closed the position at once.** The log: `a take was placed` and `an entry filled; setting its stop`, then
`perps order set-trigger: refused (400, other, Kalshi's code isn't a plain word)`, `Kalshi refused the stop`, `the position is closed at
once (stop-refused)`; the closer's `a close begins; cancelling the resting entries first`, `the reads show no position yet; trying again`
(a lagging read), then `a close filled whole` and `the close's own fills cover the position; the close ends`: flat 1.2 s after the fill.
Decision 33's close at once, the closer, and a close sent with no subaccount reaching the position each worked in production for the first
time; the cost was one minimum-quantity round trip (two fees and the spread). The request to set the stop matches Kalshi's spec (the
stop-loss leg alone), so the likely cause is decision 32's open fact: an order that names no subaccount may open a **cross** position in
the primary account, which the isolated stop endpoint refuses. The owner found no margin-mode setting on Kalshi's site. The owner's
115b: the gateway now names where an app's fill landed, in fixed words (`a fill of the app's is on <cross|isolated|…> margin, in <the
primary account|a numbered subaccount|a market's isolated subaccount|…>`), and the take is tried a fourth time.

**The fourth try, 2026-12-01 at 19:46 US Mountain (02:46 UTC), after a restart onto 115b: the fact is settled, and it breaks decision
38.** (A first press was refused `over-slippage` by the gateway before anything was sent: ETH moved between the limit given and the
press.) The take filled, and the log named where: `a fill of the app's is on cross margin, in the primary account`. Kalshi refused the
isolated stop again (`refused (400, other, Kalshi's code isn't a plain word)`), the gateway closed the position at once (`stop-refused`),
and decision 38 fired too (`the position is not on isolated margin`, the page's alert, `closed at once (not-isolated)`); `a close filled
whole`, flat 1.2 s after the fill. **An API order that names no subaccount opens a cross position in the primary account;** Kalshi's
API has no call that sets a margin mode or opens an isolated subaccount (an order's `subaccount` is 0 to 63, all cross), and the owner
found no setting on its site. Decision 38 rests on isolated margin, so the check stops here and the fact goes to the owner (the plan:
"A fact that breaks a safety rule goes back to the owner before anything more is built on it"). Each try's cost was one
minimum-quantity round trip (two fees and the spread).

## Check 5f-2: decision 32's check again, in the app's subaccount: run on 2026-12-02, a new fact

**What it shows** (step 5f-2; decisions 32, 33, 45, 49 and 50): from the small perps ticket, a minimum-quantity long take in the app's
perps subaccount with Kalshi's cross stop, then the owner's Close. It settles whether:
- an API order that names the app's subaccount opens a cross position there;
- Kalshi takes the cross stop on that position;
- the margin group made in the subaccount carries the order;
- a Close that names the subaccount reaches the position.

The first start after 5f-2 moves the margin group from the primary to the subaccount (the owner's 131a).

**The orders**, on `KXETHPERP` (bid $1.6641 / ask $1.6643 at 14:47 UTC on 2026-12-02, active, no halts), fallback `KXBTCPERP` (bid
$5.9448 / ask $5.9452):
1. **A take:** Long 1 contract (the minimum), immediate-or-cancel. Its limit is the best ask plus at most 0.2%, on the $0.0001 tick,
   given at the time from Kalshi's public data (at 14:47 UTC: $1.6660). Kalshi's cross stop-loss goes about 3% under, also given at the
   time (at 14:47 UTC: $1.6150), as a bracket with no take-profit. The ticket fills in no price: the owner types the limit and the
   stop given.
2. **The Close:** a reduce-only immediate-or-cancel sell of the app's position, at up to 1% under the best bid (decision 37), in the
   app's subaccount.

**Worst case:**
- **At the stop:** about $0.08: up to $0.051 to the stop, plus about $0.01 in fees each side.
- **Closed by hand:** about $0.04.
- **On the fallback `KXBTCPERP`:** about $0.21 at a stop 3% under.
- **In a gap past the stop:** a cross position in the subaccount reaches only the subaccount's cash, $4.00 (decision 49). A long
  can't lose more than its value, $1.67 on ETH.

**Headroom:** every perps limit stays as it is, each far above the check:
- notional $1.67 of $150;
- loss to the stop $0.08 of $10;
- the day's loss about $0 of $20 (the tries of 2026-12-01 fell on that local day);
- the subaccount's $4.00 of $100;
- one position;
- 0 resting orders of 2.

A press of the kill switch cancels no perps order before step 6. With takes only, nothing of the app's rests.

**When:** clear of Kalshi's perps funding runs (12 AM, 8 AM and 4 PM US Eastern). The position lives only seconds.

**Before:**
- Close the app if it runs.
- The subaccount holds $4.00 from check 5f-1.
- The tree is at 5f-2's commit (`96a1307`) or later.

**The steps:**
1. **Start the app:** `Remove-Item Env:IMPROVEDBROCCOLI_SYNTHETIC -ErrorAction SilentlyContinue;
   $env:IMPROVEDBROCCOLI_FUNDING_FLOOR_MICRO = '0'; pnpm start:plain`.
   **Log**, the first start's margin group, in this order:
   - `margin group: the group main holds is used; it is checked`
   - `margin group: Kalshi no longer has the group main holds; another is made` (131a)
   - `margin group: a group is made; main is to save it`
   - `margin group: main saved the group; entries may carry it`

   Then:
   - `perps start-up: done; no resting order of the app's is left`
   - `perps feed live: connected, the account channels are subscribed`

   **Stop here** if the second line is missing. That includes `Kalshi still has the group main holds` and a line saying the check
   failed or wasn't made: the old group then stays in use for the run.
2. **App, the ETH perp tab:**
   - The ticket shows. Its Position reads "No position", or lists positions in other subaccounts, none of them improvedbroccoli's.
   - Type 1, the limit and the stop given, with Long pressed, and press **Take**.

   **App:** "Placed: 1 filled, 0 resting"; within 5 s, Position "+1 contracts, cross".
   **Log:**
   - `perps gateway: a take was placed`
   - `perps gateway: a fill of the app's is on cross margin, in a numbered subaccount`
   - `perps gateway: an entry filled; setting its stop`
   - `perps order set-cross-trigger: set (active)`
   - `perps gateway: the stop is active`
   - `perps gateway: the position is in the app's subaccount`

   **Stop** if the alert "A perps position of improvedbroccoli's is outside its subaccount" shows, or the log says `closed at once`:
   the app closes the position itself; press nothing, and report the lines.
3. **App:** press **Close**. "Closed: improvedbroccoli's position is flat", and within 5 s "No position" for the app's.
   **Log:**
   - `perps closer: a close begins; cancelling the resting entries first`
   - `perps closer: a close filled whole`
   - `perps closer: the position is flat; the close ends` (or `the close's own fills cover the position; the close ends`)

**Afterwards:** the log file `%LOCALAPPDATA%\improvedbroccoli\logs\improvedbroccoli-2026-12-02.log`; Claude reads only the fixed lines
above. **Unverified:** whether Kalshi keeps the cross stop once the position is flat. The next take's stop replaces it either way.

**The run of 2026-12-02: the subaccount, the margin group and the cross stop work; Kalshi refuses a stop sent at the fill.**
- **The approval and the run:** approved (133a) and run by the owner on tara at 09:40 to 09:42 US Mountain (16:40 to 16:42 UTC), on
  5f-2's commit (`96a1307`).
- **The prices given at 16:38 UTC:** ETH bid $1.6637 / ask $1.6638, a limit of $1.6655 and a stop-loss of $1.6140.
- **The owner:** "done, all steps confirmed".
- **The log:** the perps parts' fixed lines from the run's three minutes, read by Claude.

**The start (09:40:44): as the run sheet says (131a).**
- `margin group: the app's perps subaccount is known`
- `margin group: the group main holds is used; it is checked`
- `perps order group-get: not found (404, not_found)`
- `margin group: Kalshi no longer has the group main holds; another is made`
- `perps start-up: done; no resting order of the app's is left`
- `perps order group-create: created`
- `margin group: main saved the group; entries may carry it`
- `perps feed live: connected, the account channels are subscribed`

**A first take (09:41:22): filled nothing.** `perps order create: placed`, `a take was placed`, an order update, and no fill.
Immediate-or-cancel, it found no ask at or under its limit. ETH likely rose past $1.6655 in the three minutes after the prices.

**The second take (09:41:32.837), in milliseconds after it:**

| ms | Log line | What it means |
|---:|---|---|
| +0 | `a take was placed`, `an entry filled; setting its stop` | The take filled. |
| +5 | `a fill of the app's is on cross margin, in a numbered subaccount` | The position opened on cross in a numbered subaccount. |
| +56 | `perps order set-cross-trigger: refused (400, other, Kalshi's code isn't a plain word)`, `Kalshi refused the stop`, `the position is closed at once (stop-refused)` | Kalshi refused the stop sent at the fill. |
| +57 | `perps closer: a close begins; cancelling the resting entries first` | The app's close at once began. |
| +103 | `the market's stop isn't active after a later fill; setting it again` | The run the feed's fill had queued sent the same stop again. |
| +104 | `the reads show no position yet; trying again` | The closer's read lagged. |
| +158 | `set-cross-trigger: set (active)`, `the stop is active`, `the position is in the app's subaccount` | Kalshi took the same stop. |
| +1,199 | `perps order create: placed`, `a close filled whole`, `the close's own fills cover the position; the close ends` | The close filled; the position was flat 1.2 s after the fill. |

The log has one close only: the app's close at once. The owner's Close press made no line of its own, so it joined that close or
found the position flat.

**Settled:**
- An API order that names the app's subaccount opens a **cross** position in a numbered subaccount, the app's own (the feed's fill
  named it).
- The margin group made in the subaccount carries the order.
- The held group from the primary is "not found" when read in the subaccount, and is replaced at the first start (131a).
- **Kalshi takes the cross stop on the position:** a whole-position bracket, active.
- A close that names the subaccount reaches the position and fills.

**The new fact:** the cross stop sent at the fill (from the take's answer, 56 ms before Kalshi's refusal came) was refused with a 400
whose code isn't a plain word. The same request, sent about 100 ms later, was accepted. Kalshi's spec: the cross exit trigger "Requires
an open position unless `anchor_order_id` is supplied". So the likely cause is that the position wasn't open yet on Kalshi's side
(unverified: the code isn't logged). As built, a take is closed at once whenever its stop reaches Kalshi before the position does, as
here (decision 33's rule for a refused stop); how often that happens, one run can't say. That goes to the owner before anything more
is built.

**Seen in passing:** the market read warns `margin market: "volume_notional_value_dollars" is not a usable number` every 5 s.
KXETHPERP's lifetime notional ($45 billion) is past the largest whole number in $0.000001 units. The field is used nowhere, so it is
dropped and the line is noise.

**The cost:** one minimum-quantity round trip (two fees and the spread).

## Check 5f-1: the app's perps subaccount, made and funded: passed on 2026-12-01

**What it shows** (step 5f-1; decisions 49 and 50): in production, improvedbroccoli makes its perps subaccount with a one-off
full-access key, records its number, deletes the one-off key, and moves cash between the perps primary and that subaccount at the
owner's command, in both directions. It settles two of decision 50's unverified points: whether Kalshi needs its Advanced API tier to
make a perps subaccount, and whether a new, empty subaccount is listed in the balance read.

**The actions** (no order is placed): (1) one `POST /portfolio/margin/subaccounts`, signed by the one-off key; (2) a move in of $4.00
from the perps primary to the new subaccount; (3) a move out of $1.00 and (4) a move in of $1.00, to try both directions.
**Worst case: $0.** No order, no fee; the cash moves only between the owner's own perps primary and subaccount. An unclear answer to
the make may leave an extra empty subaccount on Kalshi (it holds no cash, and uses one of 63 numbers). Run it clear of Kalshi's perps
funding runs (12 AM, 8 AM and 4 PM US Eastern), which refuse moves for a while around them.

**Before:** on Kalshi's site, make a one-off **full-access** API key and save its private-key file where you choose (as for the key
setup; improvedbroccoli deletes it at the end). The perps primary holds the cash moved earlier for decision 32's check (about $4.90).

**The steps:**
1. Start the app: `Remove-Item Env:IMPROVEDBROCCOLI_SYNTHETIC -ErrorAction SilentlyContinue;
   $env:IMPROVEDBROCCOLI_FUNDING_FLOOR_MICRO = '0'; pnpm start:plain`.
2. **App, Account tab, Keys, "Perps subaccount":** type the one-off key's ID in "Full-access key ID for the perps subaccount" and
   press **Make perps subaccount**; pick the key file; the box "Make improvedbroccoli's PRODUCTION perps subaccount on Kalshi?":
   **Make the subaccount**. The progress runs "Checking the key…", "Making the perps subaccount…", "Saving the perps subaccount's
   number…", "Deleting the full-access key on Kalshi…", "Done."; the panel then shows "Perps subaccount: made (number N)".
   **Log:** `perps subaccount: made and recorded`. If Kalshi refuses (for example a tier code), the message names Kalshi's code: stop.
3. **App, Account tab, "Perps subaccount":** "Subaccount N: $0.00" (or the line saying the core hasn't the number yet: press Refresh),
   "Perps primary: $4.9…", "Cap in the subaccount: $100.00".
4. **Move in $4.00:** type `4.00`, press **Move in**: the result says it moved; the balances read again (subaccount $4.00, the primary
   $4.00 less). **Log:** `perps transfer: a move was made`.
5. **Move out $1.00, then in $1.00:** each says it moved, and the balances follow ($3.00 / $4.00 in the subaccount).
6. Afterwards the Keys part still shows the number after a restart of the app.

**The run of 2026-12-01: passed.** Approved (128a) and run by the owner on tara, 21:24 to 21:26 US Mountain, after 5f-1's commit
(`59d95ef`). The owner: "looks good, all steps confirmed": the subaccount made with its number shown, the balances, the move in of
$4.00, the move out and back in of $1.00, and the number still shown after a restart. The log file (its fixed lines only, read by
Claude): `perps subaccount: made and recorded` at 21:24:50; `perps transfer: a move was made` at 21:25:38, 21:25:54 and 21:25:56. No
line said the full-access key may still be on Kalshi. **Settled:** Kalshi makes a perps subaccount for an account on the Basic API tier
(no Advanced tier needed); the cash moves between the perps primary and a numbered subaccount both ways at once. **Not settled:**
whether a new, empty subaccount is listed in the balance read (the section showed $0.00 either way).

## Check 5f-3: decision 32's check a third time: passed on 2026-12-02

**What it shows** (step 5f-3; decisions 32, 33, 45, 49, 50 and 51): check 5f-2's take and Close again, on 5f-3. It settles:
- whether the cross stop goes on, at the fill or within the gateway's tries (134a), so the position stays open with its stop;
- the owner's Close of a position the app holds, naming the subaccount (in 5f-2 the app's own close at once got there first);
- whether Kalshi keeps a whole-position stop once its position is flat (136a's line, about 3 s after the Close);
- Kalshi's code for a refusal, if one comes (135a).

**The orders**, on `KXETHPERP` (bid $1.6686 / ask $1.6687 at 17:32 UTC on 2026-12-02, active, no halts), fallback `KXBTCPERP` (bid
$5.9506 / ask $5.9509):
1. **A take:** Long 1 contract (the minimum), immediate-or-cancel. Its limit is the best ask plus about 0.1%, at most 0.2%, on the
   $0.0001 tick, given at the time from Kalshi's public data (at 17:32 UTC: $1.6703). Kalshi's cross stop-loss goes about 3% under,
   also given at the time (at 17:32 UTC: $1.6190), as a bracket with no take-profit. The ticket fills in no price: the owner types the
   limit and the stop given. A press that fills nothing ("Placed: 0 filled") may be pressed again once, or new numbers asked for.
2. **The Close,** pressed by the owner once the app shows the position with its stop: a reduce-only immediate-or-cancel sell of the
   app's position, at up to 1% under the best bid (decision 37), in the app's subaccount.

**Worst case:**
- **At the stop:** about $0.08: up to $0.052 to the stop, plus about $0.01 in fees each side.
- **Closed by hand:** about $0.04, plus whatever ETH moves while the position is held (a minute: cents at most).
- **On the fallback `KXBTCPERP`:** about $0.21 at a stop 3% under.
- **In a gap past the stop:** a cross position in the subaccount reaches only the subaccount's cash, about $3.9 (decision 49). A long
  can't lose more than its value, $1.67 on ETH.

**Headroom:** every perps limit stays as it is, each far above the check:
- notional $1.67 of $150;
- loss to the stop $0.08 of $10;
- the day's loss a few cents of $20 (check 5f-2's two round trips);
- the subaccount's about $3.9 of $100;
- one position;
- 0 resting orders of 2.

A press of the kill switch cancels no perps order before step 6. With takes only, nothing of the app's rests.

**When:** clear of Kalshi's perps funding runs (12 AM, 8 AM and 4 PM US Eastern). The position is held about a minute.

**Before:**
- Close the app if it runs.
- The tree is at 5f-3's commit (`b40e459`) or later.

**The steps:**
1. **Start the app:** `Remove-Item Env:IMPROVEDBROCCOLI_SYNTHETIC -ErrorAction SilentlyContinue;
   $env:IMPROVEDBROCCOLI_FUNDING_FLOOR_MICRO = '0'; pnpm start:plain`.
   **Log:**
   - `margin group: the group main holds is used; it is checked`, then `margin group: Kalshi still has the group main holds` (the one
     made in the subaccount at check 5f-2's start; `no longer has … another is made` is fine too);
   - `perps start-up: done; no resting order of the app's is left`;
   - `perps feed live: connected, the account channels are subscribed`.
2. **App, the ETH perp tab:** type 1, the limit and the stop given, with Long pressed, and press **Take**.
   **App:** "Placed: 1 filled, 0 resting"; within 5 s, Position "+1 contracts, cross", and it stays.
   **Log:**
   - `perps gateway: a take was placed`
   - `perps gateway: an entry filled; setting its stop`
   - `perps gateway: a fill of the app's is on cross margin, in a numbered subaccount`
   - either `perps order set-cross-trigger: set (active)` at once, or first up to four pairs of `perps order set-cross-trigger:
     refused (400, …)` and `perps gateway: Kalshi refused the stop; it is sent again`, then `set (active)`
   - `perps gateway: the stop is active`
   - `perps gateway: the position is in the app's subaccount`

   **Stop** if the log says `Kalshi refused the stop` with nothing after it, or `closed at once`, or the alert "…outside its
   subaccount" shows: the app closes the position itself; press nothing, and report.
3. **App:** press **Close** (within about a minute). "Closed: improvedbroccoli's position is flat", and within 5 s "No position" for
   the app's.
   **Log:**
   - `perps closer: a close begins; cancelling the resting entries first`
   - `perps closer: a close filled whole`
   - `perps closer: the position is flat; the close ends` (or `the close's own fills cover the position; the close ends`)
   - about 3 s later, one of `perps closer: a stop is still set on the flat position`, `no stop is left on the flat position` or `the
     stops on the flat position could not be read` (136a's answer).
4. Close the app.

**Afterwards:** the log file `%LOCALAPPDATA%\improvedbroccoli\logs\improvedbroccoli-2026-12-02.log`; Claude reads the perps parts'
fixed lines in the run's minutes.

**The run of 2026-12-02: passed.**
- **The approval and the run:** approved (141a) and run by the owner on tara at 10:49 to 10:51 US Mountain (17:49 to 17:51 UTC), on
  5f-3's commit (`b40e459`).
- **The prices given at 17:49 UTC:** ETH bid $1.6668 / ask $1.6669, a limit of $1.6685 and a stop-loss of $1.6170.
- **The owner:** "done, all steps confirmed", with a screenshot of the ticket showing "Placed: 1 filled, 0 resting" and Position "+1
  contracts, cross".
- **The log:** the perps parts' fixed lines from the run's minutes, read by Claude.

**The start (10:49:20):**
- `margin group: the group main holds is used; it is checked`, then `Kalshi still has the group main holds` (the group made in the
  subaccount at check 5f-2's start);
- `perps feed live: connected, the account channels are subscribed`;
- `perps start-up: done; no resting order of the app's is left`.

**The take (10:50:37.679), in milliseconds after it:**

| ms | Log line | What it means |
|---:|---|---|
| +0 | the feed's order update, `an entry filled; setting its stop` | The feed told of the fill before the take's answer came. |
| +2 | `a fill of the app's is on cross margin, in a numbered subaccount` | The position opened on cross in the app's subaccount. |
| +4 | `perps order create: placed`, `a take was placed` | The take's answer. |
| +58 | `perps order set-cross-trigger: refused (400, other, Kalshi's code cannot_set_exit_trigger:_no_open_position_on_this_slot:_invalid_parameter)`, `Kalshi refused the stop; it is sent again` | Kalshi refused the stop sent at the fill, and named why (135a). |
| +367 | `set-cross-trigger: set (active)`, `the stop is active`, `the position is in the app's subaccount` | The second try, 250 ms later, was taken (134a). |

**The Close (10:51:37.562, about a minute later):** `a close begins; cancelling the resting entries first`, the feed's order update
and fill, `perps order create: placed`, `a close filled whole`, `the close's own fills cover the position; the close ends`, all within
0.1 s. 3.1 s later: `perps closer: no stop is left on the flat position` (136a).

**Settled:**
- **The refusal at the fill is the position's race:** Kalshi's code says there was no open position on the subaccount yet. It came 58 ms
  after the fill, even though the feed had already told of the fill; the same stop 0.3 s later was taken. So waiting for the feed's
  fill (134b) would not have been enough, and the gateway's tries (134a) are what hold the position.
- **A position of the app's is held with Kalshi's cross stop** in its subaccount, and the owner's Close, naming the subaccount, closes it.
- **Kalshi keeps no stop on a flat position:** 3 s after the Close, the market's stops in the subaccount showed none active or pending.
  No delete is needed (136b).
- The margin group made in the subaccount is kept by Kalshi across a restart of the app.

**The cost:** one minimum-quantity round trip (two fees and the spread) and about a minute's move in ETH.
