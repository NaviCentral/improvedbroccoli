# The trade ledger

*Carried from fluffyfiesta at improvedbroccoli's fork (decision 3). "improvedbroccoli" replaces fluffyfiesta's name where this describes the app, and fluffyfiesta's decisions are cited as such. The dated events before 2026-11-29 it records (the owner's checkpoints, the production checks and runs) were fluffyfiesta's.*

*What the trade ledger records, from where and when, how it's stored, what it reports and how it reconciles with Kalshi's statement. Sources: KaDesk's plan ("The money path", "The raw feed", "Phases", "Risks"), KaDesk's decisions 8, 10, 12, 15 and 22, CLAUDE.md's data boundary, and KVoo's D31, KVoo's D36, KVoo's D48, KVoo's D50 and research notes as they stood at 7874b45; written 2026-11-16 for phase 1 (KaDesk's decision 9), revised on 2026-11-16 after review (KaDesk's decision 15), on 2026-11-17 for KaDesk's decision 22 and step 6a, and on 2026-11-18 for KaDesk's decision 23 and steps 6b and 6c.*

improvedbroccoli's docs stand alone (fluffyfiesta's decision 4; KaDesk's decision 9 before it), so each rule below is written out in full. KVoo's D-numbers appear only as history, in the tags. Where KaDesk's plan or a decision replaces a KVoo rule, the rule is improvedbroccoli's version, and the tag says what it replaces. Kalshi facts come from KVoo's research notes, checked on 2026-11-06 to 2026-11-11, and aren't rechecked for Kenning yet; they're marked as such until phase 1 does.

The order path is in [order-entry.md](order-entry.md) and [positions.md](positions.md), and the kill switch is in [stopping.md](stopping.md). This file is only the record of what happened.

## What the ledger is

- **A read-only record of the owner's trading.** It's built from Kalshi's fills, settlements and fees. It never sends an order, changes a limit or feeds a cap. *(KVoo's D31; KaDesk's plan, "Phases")*
- **It's data for the owner and their tax preparer, not tax advice, and the reports follow Form 8949.** The IRS has given no guidance on event contracts, and three treatments are argued: capital gains (Form 8949 and Schedule D), Section 1256 (Form 6781, 60/40, valued at the year's end) and wagering. The owner accepts Form 8949. The ledger records what all three need, the yearly report follows Form 8949, and improvedbroccoli gives no tax advice. *(KaDesk's decision 22 point 6; KVoo's D31)*
- **Why it exists:** Kalshi sends no form for event-contract trading: its 1099-INT is for interest and its 1099-MISC for rewards, and it says it doesn't report profits or losses to the IRS (Kalshi's Tax Info page, seen 2026-11-09). Its own profit-and-loss statement updates only monthly. So the per-trade record, which the owner's US Form 1040 needs at the end of each calendar year, has to be improvedbroccoli's own. *(KaDesk's decision 22 point 6; KVoo's D31 and research notes; not rechecked for Kenning)*
- **It exists before the first real order.** Phase 1 records every fill, settlement and fee, and the recorder is ready before the first real order. The reason is that Kalshi serves a settlement's detail from its live tier only (the recent data it keeps in full; older records lose the detail, and how long the live tier lasts is unverified), so a ledger started later would find older settlements without it. *(KVoo's D31 and KVoo's D48 point 22, which built it in KVoo's M4; KaDesk's plan, "Phases" and "Risks")*
- **Phase 1 records; phase 3 shows.** Phase 1 only collects the data. Phase 3 adds P&L, fills and settlements on screen, the yearly summary, the CSV export and reconciliation. *(KaDesk's plan, "Phases")*

## What's recorded, and where it comes from

All of it comes from Kalshi's private feed and REST reads, through the core. The core stores each record as it learns of it. *(KVoo's D31 and architecture notes; KaDesk's plan, "The raw feed")*

| Record | Source | Notes |
| --- | --- | --- |
| **Fills** | The private `fill` channel, and REST fill reads for catch-up | A fill has its `fill_id` (the `trade_id`), `order_id`, the side, the count, the prices, whether it took or made liquidity, its fee, its time and its subaccount. It carries no cash change. |
| **Settlements** | `GET /portfolio/settlements`, live tier only | The market's result, the YES and NO counts and costs, the revenue, the settlement time and the value. No historical endpoint has these fields. Stored exactly as received (KaDesk's decision 15). |
| **Fees** | The fill's fee, and the settlement's `fee_cost` | A settlement's `fee_cost` is the sum of trade fees already paid on the position. It mustn't be counted a second time. |
| **Transfers** | `GET /portfolio/subaccounts/transfers` and `GET /portfolio/intra_exchange_instance_transfers` | Moves between the owner's subaccounts, and between Kalshi's internal account types. Each item is stored exactly as received, keyed by `transfer_id`. *(KaDesk's decision 23 point 1)* |

*(Kalshi's fields: KVoo's research notes, "Cash and account records"; not rechecked for Kenning. The recorder's channels: KaDesk's plan, "The raw feed".)*

- **Phase 1's recorder holds every fill, settlement and fee, from the first one.** Fills reach it through the `fill` channel and the REST fill reads reconciliation uses. Settlements, deposits, withdrawals, credits and transfers are read every hour, while Kalshi still serves their detail, and each is stored exactly as received, so the ledger can be rebuilt from them. *(KaDesk's plan, "Phases"; KVoo's D48 point 22; KaDesk's decision 15 point 8)*
- **Reads name the subaccount.** Positions default to the primary account, and orders and fills default to every subaccount, so each read the ledger relies on names the account it means. The ledger covers the primary account during phase 1's gate and a subaccount only if the trading key names one (KaDesk's setup step, which made one, was left behind at the import). *(KaDesk's plan, "Relationship to KVoo"; KaDesk's decision 12)*
- **Every row records its environment and its subaccount.** improvedbroccoli writes only production's rows, though the table's check still admits `demo` (a migration's text never changes), and a demo row never enters the yearly summary or the export. The primary account's fills from phase 1's gate stay in the ledger, with their subaccount number on every row. *(KaDesk's decision 15 point 8; KaDesk's decision 3; KaDesk's decision 12, which counts the daily cost per environment)*
- **A fill's fee is recorded as Kalshi reports it.** Whether fill fees are net of Kalshi's rounding isn't stated by Kalshi, and which price grid the owner's account is on (the cent or finer) wasn't known at the last check. Both are read from Kalshi's data when the ledger is built. *(KVoo's research notes, "Fees" and "Cash and account records"; unverified)*
- **Gaps the API leaves.** A complete ledger can't come from the REST API alone: older settlements lose their detail, cash freed when opposite positions net off (netting) is itemised only in FIX (Kalshi's trading protocol, separate from its REST API), and interest isn't shown at all. Whether the ledger fills these gaps by import is an open question. *(KVoo's D31 and KVoo's D48 point 16, research notes; unverified for Kenning)*

**As built (step 5).** The private feed ([market-data.md](market-data.md), "The private channels") parses each `fill` message into improvedbroccoli's units and offers it as an event. Step 6a stores them ("As built (step 6a)", below). A fill arrives with `trade_id` (the ledger's `fill_id`), `order_id`, `client_order_id`, `market_ticker`, `is_taker`, `outcome_side`, `book_side` (optional: left out when absent or unreadable), `purchased_side`, `yes_price_dollars`, `count_fp`, `fee_cost`, `post_position_fp` (signed), `ts_ms`, `subaccount` and `exchange_index`; `fee_cost` is recorded as Kalshi reports it. The `fill` channel carries no `seq` and Kalshi replays nothing after a reconnect, so a fill missed while disconnected can't be seen in the stream: after every stream start (the first included, since fills made while the core was down are only there) and every missed signal, fills must be read again over REST, and the ledger's catch-up (the REST fill reads) is what closes the gap ([positions.md](positions.md), "Reconciling positions and orders"). The raw recording of the private channels is for replay, not the ledger's source, as above. Notes for step 6: dedupe fills by `trade_id`, since the stream and the REST reads overlap after a reconcile; a fill's or order update's costs and fees, when absent, are unknown, never 0; and the feed is account-wide and passes `subaccount` through, so the ledger decides what to do with subaccounts 1 to 63. *(KaDesk's decision 21 point 8; KaDesk's decision 17)*

**As built (step 10a-i): the fill catch-up** (KaDesk's decision 48; `packages/core/src/ledger/fill-catchup.ts`, the reads in
`packages/core/src/kalshi/orders.ts` and `fills-map.ts`). The core reads Kalshi's fills again over REST and hands each to the ledger
beside the feed's, so a fill the feed missed is recorded.

- **When:** 30 s after start; after every stream start of the `fill` channel and every missed message on it or on no channel, rounds at
  least 2 s apart; and every hour after a round that succeeded. A failed round is tried again after 1, 2, 5, then 15 minutes, and a
  stream start meanwhile waits for that. Orders don't wait for it (KaDesk's decision 48 point 5).
- **What it reads:** `GET /portfolio/fills` for every subaccount, every page at 1000 a page, from the mark less 10 minutes; then
  `GET /historical/cutoff`, and `GET /historical/fills` the same way when the start is before Kalshi's cutoff for fills
  (`trades_created_ts`). Reading the live tier first means a fill that moves to the historical tier meanwhile is still read. `min_ts`
  is sent in whole Unix seconds; Kalshi's docs don't give its unit or whether it is inclusive (unverified), and the 10-minute overlap
  and the dedupe cover either. The reads use the read key at the read limiter's background priority, behind the order path's reads.
- **The mark** is where the last round that succeeded began, in Kalshi's time (the PC's clock plus the offset measured from Kalshi's
  `Date` header, step 9c-i). Within a run, a PC clock that steps forward can't move the next start past what was read. The mark is kept in the ledger's `meta`
  table (`fill_catchup_mark_ms`), written only once every fill its round handed over has been written, so a start reads from it. With
  none stored, the first round reads from the ledger's first day: the local midnight of the earliest fill or order event it holds, or
  of today when it holds neither. A round begun before Kalshi's clock is measured keeps its mark for the run only. It never reads from
  before the records' start, 2026-01-01 00:00 US Eastern (`min_ts` at least one second before it), and records no fill Kalshi returns
  that is timed before it, with no line: decision 25 (`ledger/records-start.ts`).
- **How a fill is stored:** parsed into the feed's shape (`fills-map.ts`, the same rules as the feed's parser) and recorded with source
  `rest` (KaDesk's decision 48 point 4). REST gives no client order ID and no position after the fill, so those stay empty, and the fill is tied
  to its order by Kalshi's order ID. Its `raw` is the item re-serialised (`JSON.stringify` of the item as parsed), not the page's text
  byte for byte. The store's own rules then apply: a copy with the same facts is a repeat (nothing written; times compared to the second,
  optional facts only when both carry them), one that adds a fact is kept as an extra, and one that differs is kept beside the first as
  a conflict, with the line `ledger: a fill differs from the one already recorded; both are kept`.
- **A page that can't be read in full** (an item that doesn't parse, a repeated cursor, more than 200 pages) records what it could and
  fails the round, so the mark doesn't move; the line `ledger: a fill read from Kalshi could not be read; trying again` says so, at
  most once every 10 minutes.
- **Its lines** are fixed phrases with a count at most: `ledger: Kalshi's fills are checked (<n> read)`,
  `ledger: Kalshi's fills could not be checked yet; trying again`, and `ledger: the fill check's mark could not be stored; it is kept for
  this run`.
- **Subaccounts:** Kalshi gives `subaccount_number` only "for direct users". A REST fill without one is stored with none, which the
  ledger reads as the primary account. Phase 1 trades only the primary account; before subaccounts trade, a REST fill without one should
  be counted or refused. Still open at step 12b (KaDesk's decision 57), which starts trading in the subaccount: KaDesk's demo rehearsal was to show whether
  Kalshi's fills there carry `subaccount_number`.

**KaDesk's demo check of the catch-up (step 10a-ii; history).** KaDesk's decision 48 point 8: with the private feed held off, it bought and sold 1 YES in demo, checked that the REST fill read found both orders' fills and the reconnect's catch-up put them in the ledger once each, with source `rest`, and that a second round added nothing. Kenning's copy was deleted in the demo cut (Kenning's decision 28); a production check of the catch-up, if the cut-over needs one, is written then (Kenning's decisions 25 and 26). What it showed about Kalshi: demo's book can hold a fraction of a contract at the ask (it met 0.66), and a fractional `reduce_only` sale fills there ([kalshi-facts.md](kalshi-facts.md)).

### Other records that may belong here

KVoo's D31 also listed transfers, orders, fees and the audit log among its permanent records, and KVoo's D50 added interest and rewards as separate lines in the yearly summary. KaDesk's plan says only that phase 1 records every fill, settlement and fee; KaDesk's decision 15 adds that deposits, withdrawals and credits are stored as received, and KaDesk's decision 23 adds the two transfer lists. How they're processed is an open question for phase 3, below.

- **Transfers and deposits.** Kalshi's `GET /portfolio/deposits`, `/withdrawals` and `/portfolio/credit_history` are read and stored exactly as received (KaDesk's decision 15 point 8). So are its two transfer lists, `GET /portfolio/subaccounts/transfers` (moves between the owner's subaccounts) and `GET /portfolio/intra_exchange_instance_transfers` (moves between Kalshi's internal account types), each item kept as received, with kinds `subaccount-transfer` and `internal-transfer`, keyed by `transfer_id` (KaDesk's decision 23 point 1). improvedbroccoli's shard-funding step makes its own moves between exchange shards with the trading key (Kenning's decision 42; the subaccount transfers aren't used). How transfers are processed in the summary is open. *(KVoo's D31; KaDesk's decisions 10, 15 and 23)*
- **Rewards and interest.** KVoo took rewards from the credit history, and interest from Kalshi's activity export or its 1099-INT, since the API shows none. Kalshi reports them on forms of their own, so they would be separate lines from the trades. The credit history is stored as received; how rewards and interest are processed is open. *(KVoo's D50; unverified for Kenning)*

## How it's stored

- **A database file of its own, apart from the market data (decided).** KVoo's D31 put the permanent records in `records.db`, a second SQLite file beside the market-data file, so that compaction or a rebuild of bulk data can't touch the records. improvedbroccoli's ledger is likewise its own file: `<data>\<environment>\ledger.db`, one per environment (a simulated run's is in its own data folder), and every row names its environment and its subaccount. *(KaDesk's decision 22 points 1 and 4)* Every subaccount's fills are recorded, each with its number, since the feed is account-wide and the yearly report chooses what it counts. The file, with its backups, moves with development to a new PC (see [workstation-setup.md](workstation-setup.md)). *(KaDesk's decision 15 point 8; KVoo's D31; KaDesk's plan, "Architecture" and "Phases")*
- **Never pruned or compacted.** The ledger is the owner's financial record. Retention and compaction rules, such as those for books and candles, never apply to it. *(KVoo's D31)*
- **Durable writes.** `synchronous=FULL`, and critical writes on a worker of their own, so a ledger write never waits behind market-data batches. No cross-file transaction is needed, since market data never has to commit together with an order. *(KVoo's D31; KVoo's architecture notes)*
- **Backups.** Two kinds, each a full copy made with SQLite's `VACUUM INTO` into `ledger-backups` beside the file: one before each migration, 3 kept ("As built (step 6b)", below), and the daily backup, 3 kept, besides any older one holding rows the ledger lacks (KaDesk's decision 21 point 4, KaDesk's decision 24 point 1; "As built (step 6c)", below). Settlements are read hourly (the same point). Both kinds sit on the same disk as the ledger, so they guard against a damaged file or a bad write, not against losing the disk. *(KVoo's D31 and KVoo's D36 point 3)*
- **Not in the raw feed's files.** The raw feed is append-only daily files, and the private channels and the order path's REST responses are in a private file of their own (KaDesk's decision 8 point 8). The ledger is derived data in SQLite, and it's rebuilt from Kalshi's own records as stored (settlements, deposits, withdrawals, credits and transfers, exactly as received), not from the recordings. *(KaDesk's plan, "Architecture" and "The raw feed"; KaDesk's decisions 8 and 15)*
- **New code.** KVoo never built its records store, so the copy list (KaDesk's decision 4, [import.md](import.md)) brings only the market-data storage worker. The ledger's store is written in phase 1. *(reuse.md; KVoo's D42 point 2)*
- **A store is a guarded path.** Changes to it need the owner's approval, a fresh-eyes review, and unit tests (Kenning's decision 22 leaves stores out of the mutation tests). The ledger's arithmetic is guarded as part of a store (KaDesk's plan, "Testing and process", the "Keys, stores, recorder" row), and a shared `money.ts` is guarded as code that feeds the caps (KaDesk's decision 12 point 3). Which of the summary's code counts as guarded is set when the guarded-paths file is made. *(KaDesk's plan, "Testing and process"; KaDesk's decisions 7 and 12)*

**As built (step 6a).** The ledger runs on a worker thread of its own (`ledger-worker.cjs`, built from `packages/core/src/ledger/`), so a ledger write never waits behind market-data batches. The file is in WAL mode with `synchronous=FULL`. It has five tables (`fills` and `fill_conflicts` from step 6a, `records` from step 6b, `order_events` from step 7a, `audit_log` from step 9c-iii), all append-only: the database itself refuses any change or deletion of a kept row, including SQLite's `INSERT OR REPLACE` (which would otherwise delete and rewrite one) of a fill or of a kept copy with the same facts (one gap is left: a hand-written replace that reuses a kept copy's row number, which improvedbroccoli never writes, since SQLite gives a trigger no reliable way to tell it from a new row), and the protections are checked, and any missing one re-made, every time the file is opened.

- **`fills`:** one row per `trade_id`: the fields in improvedbroccoli's units, the source (`feed` or `rest`), the time the core received it, and Kalshi's message exactly as received. *(KaDesk's decision 22 point 2)*
- **`fill_conflicts`:** a later copy of a fill that differs from the one already kept, or that adds a detail to it.
- **`records`:** Kalshi's account records (step 6b, below).

The rules:

- **A fill seen again.** An exact repeat is skipped. A copy whose facts differ is kept as a conflict, beside the first and with the first untouched, and a fixed line says so. The facts compared are the order, the market, the side, taker or maker, the price, the count, the fee, the time to the second, and each optional field both copies have. A copy that differs in nothing but has an optional fact the kept one lacks (its subaccount, say, or the side bought) is kept beside the first too, marked as adding those facts, with no line; the first row is never changed. So nothing a later copy adds is lost. A copy whose time falls across a second boundary from the other (...999 ms against ...000 ms) is taken for a conflict, which fails safe: an extra row, nothing lost. *(KaDesk's decision 22 point 3)*
- **Limits on a fill.** Strings in a fill are limited to 200 characters, as the parser limits them, and the raw message must not be empty.
- **One environment per file.** The file records its environment, and opening it as the other environment is refused.
- **The core queues each fill from the private feed** and has it written one at a time, in order. After a worker restart it sends the queue again; an exact repeat is skipped, so nothing is written twice.
- **A fill the worker can't read is dropped,** with the fixed line `ledger: a fill could not be recorded`. The way back for it is the raw recording of the private feed and, from step 10a-i, the REST fill catch-up ("As built (step 10a-i)", above).
- **A failed write never drops a fill.** The worker tells a fill it can't read (above) apart from a failed write (a full disk, a locked file, an I/O error). For a failed write the fill stays first in the queue, the worker is restarted with backoff and the fill is sent again, and main hears `ledger: a fill could not be written yet; trying again` at most once a minute. The fills behind it wait in memory, in order.
- **A fill the feed itself can't read, or one on an unknown subscription, never reaches the ledger.** The feed signals it as missed, and from step 10a-i the fill catch-up reads it again over REST ("As built (step 10a-i)", above), and the raw recording of the private feed keeps it too.
- **The shutdown fits its bound.** The ledger's stop takes about 2 s to write what's queued, then about 1 s to close. Its last writes are on disk before the core says it has shut down, and `ledger: <n> fills not yet written at shutdown` is said, if any are left, as soon as the writing time is up, before the close.
- **No line holds an ID, ticker, price, count or Kalshi's text.** The lines are in [desktop.md](desktop.md).
- **The gateway (step 9) must refuse orders while the ledger isn't ready,** the same guard as for the private feed.
- **Backups** came later: the backup before a migration in step 6b, ahead of KaDesk's decision 22 point 5's plan, since 6b has the first migration ("As built (step 6b)"), and the daily backup in step 6c ("As built (step 6c)"). *(KaDesk's decision 22 point 5)*

**As built (step 6b).** The core reads Kalshi's account records every hour, with the read key, and keeps each item exactly as received. The lists are settlements, deposits, withdrawals, credits and, from KaDesk's decision 23, the two transfer lists. The reader and the year-end recorder start whether or not the market-data storage did. Besides the kinds those lists give, the records table holds `year-end` (the year-end values, below) `market-result` (the records backfill's market results; "As built (the backfill, the records phase's step 2)", below) and `interest`
(the interest the owner types in for a year; "As built (the year's figures, the records phase's step 3)", below). *(KaDesk's decisions 22 and 23)*

- **Storage: schema version 2.** The `records` table is new, and every table is append-only: an UPDATE, a DELETE or a REPLACE of a kept row is refused, and the protections are made again every time the file is opened. A new file started at version 2 (version 3 from step 7a, version 4 from step 7b-iii, version 5 from step 9c-iii). *(KaDesk's decision 22 points 2 and 5)*
- **Migration from version 1, with a backup first.** Step 6b has the first migration, so it brought forward the backup before a migration (KaDesk's decision 22 point 5 had it in step 6c; the decision stands as written, and the daily backup came in 6c).
  - The backup is a full copy made with `VACUUM INTO` into `<data>\<environment>\ledger-backups\ledger-v1-before-v2-<UTC stamp>.db` (`ledger-v<n>-before-v3-…` from step 7a, `ledger-v<n>-before-v4-…` from step 7b-iii, `ledger-v<n>-before-v5-…` from step 9c-iii), created exclusively, so an existing file is never overwritten, and (from step 7a) flushed to disk before it's checked.
  - The copy is checked (SQLite's `quick_check` and the fill count) before the ledger file is changed.
  - The change itself is in one transaction.
  - Old backups are pruned, keeping 3, only after that transaction commits.
  - A backup that can't be made or checked leaves the ledger file as it was.
- **What a record is.** Each item is kept as received (its JSON), with its list, its identity, the time it carries and when the core received it. A round reports each item as one of three things: **added** (new), **repeat** (the same as the latest kept version) or **changed**: a new version is kept beside the earlier ones, and nothing is overwritten. A record that changes A, then B, then A again reports the last as a repeat, since it matches the latest version kept for it, so the latest state is read from the versions' receipt times, not from the highest row. *(KaDesk's decision 22 point 2)*
- **The reader.** It runs hourly, the first round a minute after start.
  - **Subaccounts:** those the fills name (later copies included) plus every subaccount Kalshi lists (`GET /portfolio/subaccounts/balances`). If the listing fails, the fills' subaccounts only are read, with a line.
  - **Each list is collected in full, then written oldest first,** so a round cut short never moves the window past unread items.
  - **The window:** settlements and credits are read from the latest kept time minus 7 days, and never from before the records' start, 2026-01-01 00:00 US Eastern (decisions 7 and 25; `ledger/records-start.ts`): with nothing kept, from one second before it. Deposits, withdrawals and the two transfer lists have no time filter at Kalshi and are read in full each round. A list is read to at most 200 pages a round (about 200,000 items, far past one account's needs); a newest-first list longer than that could leave its oldest items outside the next round's window, which the line about more pages would show.
  - **The records' start:** an item of any list timed before it is left out, with no line (it is the rule, and the lists read in full would say it every hour). An item with no record time is kept, as before, since it can't be placed either side of the start and Kalshi may not serve it again; the year's figures count it as unreadable.
  - **Odd items:** a record time before 1970, and a `created_ts` of 0 (Go's zero value for a whole number), is left off the record, and the record is kept. An item missing its usual identity is kept under a hash of its text (`hash:<sha256>`), with a line. A record the store refuses is counted as unreadable and the list goes on.
  - **Lines** (fixed; none holds an ID, ticker, price, count or Kalshi's text; the list is named in place of `<list>`):
    - `ledger: account records read (<n> new, <m> changed)`
    - `ledger: could not read <list> from Kalshi; trying again next hour`
    - `ledger: account records round stopped; trying again next hour` (a round that failed in a way no list accounts for)
    - `ledger: <n> <list> items could not be read`
    - `ledger: <n> <list> items had no usual identity; kept under a hash of their text`
    - `ledger: <list> has more pages than one round reads; the rest next hour`
    - `ledger: a settlement record changed; both versions are kept`
    - `ledger: could not list the subaccounts; reading those the fills name`
    - `ledger: account records could not be started`
- **Transfers.** Each round reads `GET /portfolio/subaccounts/transfers` and `GET /portfolio/intra_exchange_instance_transfers` in full. Each item is kept as received (kinds `subaccount-transfer` and `internal-transfer`, keyed by `transfer_id`). A transfer's status can change: the new version is kept beside the old, with no line. **improvedbroccoli's own cash moves between shards** (Kenning's decision 42) are among the intra-exchange transfers: this hourly copy of Kalshi's list is the ledger's only record of them. Funding writes nothing to the ledger, and a move has no audit row; its journal is the record ([order-entry.md](order-entry.md), "As built (shard funding)"). *(KaDesk's decision 23 point 1)*
- **Year-end values.** The year's end is 23:59 US Eastern on 31 December, always Eastern Standard Time (UTC-5). The core checks an hour apart, the first check a minute and a half after start, and sets a precise timer when the year's end is less than an hour away. None is recorded before 2026's: the ledger began in November 2026, so an earlier year's end has no ledger behind it. Only the most recent year's end is ever recorded, so a gap of more than a year leaves the older year unrecorded. *(KaDesk's decision 22 point 7; KaDesk's decision 23 point 2)*
  - **Both paths** cover every subaccount Kalshi lists plus those the fills name, and the summary records which (Kalshi's list, or the fills' only). Each record carries when its positions were read.
  - **On time** (within 2 minutes after the year's end): for each subaccount, the open positions Kalshi reports, each with its market's object (last trade, bid and ask) as received, one record per position, and then a summary record that marks the year done. An on-time run that fails (a market's price can't be read, the subaccounts can't be listed) is retried about every 30 seconds inside those 2 minutes, and then the late path takes over.
  - **Late** (more than 2 minutes after the year's end, with no summary yet, such as when improvedbroccoli was closed at New Year): the positions Kalshi reports then, the ledger's fills since the year's end, the markets settled since, and for each of those markets the one-minute candle for the year's last minute. One record per market, marked late, and then the summary. The fills work the positions back to the year's end, so a late record is exact only if no fill was missed; step 10's REST catch-up closes that. From the third failed late run, a market whose one-minute candle still can't be read is recorded with `candleError` and the year finishes.
  - **Keys:** a late record and a partly written on-time one share the key `<year>|<subaccount>|<ticker>`, so both can be kept for a position; the report prefers the one with `late: false`.
  - **The lines** are `ledger: the year-end values for <year> are recorded (<n> positions)`, `ledger: the year-end values for <year> are recorded late (<n> markets)`, `ledger: the year-end values for <year> could not be read; trying again later` and `ledger: the year-end values could not be started`. The lines are in [desktop.md](desktop.md).
  - **Advice:** keep improvedbroccoli running over New Year's Eve, for the on-time values.

**As built (step 9c-iii).** The ledger file is at version 5: it adds `audit_log`, the audit log (KaDesk's decision 40 point 5, KaDesk's decision 43 point 6), append-only like the other tables (no update, no delete, no insert over a stored row). Opening a file of version 1 to 4 updates it to version 5 the same way as before: a backup first, then one transaction. Each row is one order action or one of the owner's stops: its time and source (the core or main), its kind (`intent`, `cancel`, `lock`, `unlock`, `latch`, `rearm`), the order's key and market for an intent or a cancel, the outcome (a fixed word) and the reason or Kalshi's error code. Never a price, a count, an ID other than the order's key, or Kalshi's text. The rules are in [order-entry.md](order-entry.md) ("The audit log").

- **An earlier improvedbroccoli refuses a version 5 file** ("the ledger file is newer than this improvedbroccoli"). The way back is the `ledger-v4-before-v5-…` backup made before the update.
- **The daily backup counts the audit rows too:** the copy must hold as many as the ledger, and an older daily backup is deleted only when every audit row it holds is in the ledger (as for fills, records and order rows).

**As built (step 7b-iii).** The ledger file is at version 4. It adds no table: the committed orders gain `amended` rows, which carry an order's new maximum cost and fee after it grew on Kalshi (KaDesk's decision 28; the rules are in [order-entry.md](order-entry.md), "As built (step 7b-iii)"). An earlier improvedbroccoli would leave such a maximum out of the day's cost, so it refuses a version 4 file ("the ledger file is newer than this improvedbroccoli"). Opening a version 1, 2 or 3 file updates it to version 4 as before: one checked backup first (`ledger-v<n>-before-v4-<UTC stamp>.db`), then one transaction. The way back is that backup, restored as in "Restoring a backup" below.

**As built (step 7a).** The ledger file is at version 3: it also holds the committed orders, in `order_events`, a table only ever added to like the others (KaDesk's decision 24 points 2 and 3; the rules are in [order-entry.md](order-entry.md), "As built (step 7a)"). Opening a version 1 or 2 file updated it to version 3 the same way as 6b's update (to version 4 from step 7b-iii): one checked backup first (`ledger-v<n>-before-v3-<UTC stamp>.db`; from version 2 the check counts the records too, and the order rows), then one transaction. The daily backup's checks cover the table: a copy is checked for as many order rows as the ledger, and an older backup's order rows must all be in the ledger (each row alike in every column but its row number and environment) before it's deleted. A ledger moved to version 3 is refused by an earlier improvedbroccoli ("the ledger file is newer than this improvedbroccoli"); the way back is its `ledger-v2-before-v3-…` backup, restored as in "Restoring a backup" below.

**As built (step 14): reading the ended orders.** Besides the open orders, the store answers `endedOrdersSince(sinceMs, limit)`: the orders whose state is `executed` or `canceled` (a refused order isn't one) and whose `stateAtMs`, the time of the ending row, is at or after `sinceMs`, newest end first (a tie by key), at most `limit`, in one query. Each comes with `cancelAsked`, true when the order has a `cancel-asked` step, at any time (even one written after the ending row, a cancel that raced Kalshi's own): a cancel improvedbroccoli asked for, as against one made on Kalshi's side, which has none. A later row that doesn't end the order doesn't move its state or time; a later ending row replaces the first (KaDesk's decision 25: the state is the latest ending row), so a second `canceled` row with a smaller count moves `stateAtMs` later, a later `executed` row makes it executed at that time, and a later `refused` row takes it out of the list; any of them can move the order across `sinceMs`. `sinceMs` must be a finite number of 0 or more and `limit` a whole number from 1 to 1000, or the call fails with 'a request could not be read' (permanent). The account panel's "ended today" list reads it. The query scans every committed order, as `openOrders` does, which is fine now; past about 50,000 orders, a partial index on the ending rows' time would keep it fast.

**As built (the page phase: the chart's fill markers): reading a market's fills for the chart's markers.** The store answers `marketFills(ticker, fromMs, limit, subaccount)`: the fills of one market and one account (a fill's own subaccount, else the one a kept copy beside it adds, else the primary account, 0: as `fillsSince` reads it) with `ts_ms` at or after `fromMs`, the NEWEST `limit` of them (1 to 10,000; the page asks for 2,000), returned oldest first (then by trade ID). It reads only the columns of a fill, not its raw text, and writes nothing; a fill whose conflicting copy is kept in `fill_conflicts` comes back once, as the fill. The page asks for the trading account's only, as the ticket does (the reads name the subaccount, above); with no valid account, or while the ledger isn't ready, the core answers "the fills are not available". Any other argument out of range fails with 'a request could not be read'. It is one of the unqueued calls on the ledger's worker ("As built (step 6a)"), so the daily backup, which holds the worker while it copies the file, can delay it past the call's 10 s timeout; the page then shows no markers (the failure is described in our own words, and the fills are not logged). The markers are drawn in the page's terms by the core (`packages/core/src/ledger/owner-fills.ts`): a fill without `post_position` (Kalshi's REST fills carry none) gets the position before it from its neighbours in the read, and a fill that crosses zero is two markers. Account data: it is never logged.

**As built (the ledger export, Kenning's decision 66).** The owner can export the whole ledger at any time, from the Account tab's Records section
("Export the ledger…"), to CSV, Excel or both.

- **The dialog:** two format boxes (at least one stays ticked); the folder, the last one exported to or else Documents, changed with
  Browse…; the name, the PC's date as yyyy-mm-dd, each format adding its extension; the row count and the first and last dates. An
  existing file is named and asked about before it's replaced; afterwards the files written, with "Show in folder". The rows are read
  from the core when the dialog opens (for the count) and again at Export; the dialog keeps the count, never the rows.
- **The table** (`packages/core/src/ledger/ledger-export.ts`): every fill and every account record of the kinds settlement, deposit,
  withdrawal, credit, subaccount transfer and internal transfer (the year-end values and the market results aren't exported), oldest first, production rows
  only, one row each: Time (US Eastern), Time (UTC), Kind, Market, Side, Action, Count, Price, Amount, Fee, Liquidity, Result,
  Subaccount, Order ID, ID, Note. Counts and money are exact decimal text from the ledger's integers.
  - **A fill's side is the contract traded.** Kalshi's `outcome_side` is the direction the fill moved the position (buy YES and sell NO
    are both `yes`; docs.kalshi.com, "order direction"), so a sale trades the opposite side, priced in that side's own terms (selling 3
    YES at 0.56 exports YES, 0.56, amount 1.68). A fill whose buy or sale isn't recorded (Kalshi's REST fills carry none, unless a kept
    copy from the feed adds it) shows Kalshi's direction with the note "buy or sale not recorded; moved the position toward YES" (or NO);
    the records phase's lots work it out from the running position.
  - **A settlement's** amount is its revenue (Kalshi's cents, as dollars); its fee figure (the trade fees already paid on the position)
    is in the note, not the Fee column, so the column adds up to the fees paid, once. Deposit and withdrawal fees are in Fee.
- **The read** is the store's `exportSource()`, one of the unqueued calls on the ledger's worker (as `marketFills`): every fill with its
  subaccount and action resolved from a kept copy where the row lacks them, and the latest version of every record.
- **Main writes the files** (`apps/desktop/src/ledger-export.ts`), answering only the main window's page. A file goes only to a folder
  main itself handed out (the default or Browse), never a device path (`\\.\` or `\\?\`); the name is checked (Windows' forbidden
  characters and reserved names, at most 100 characters); each file is written to a temporary name and renamed over its target; one
  export runs at a time; a failure part-way says which file was written. The CSV is UTF-8 with a byte-order mark, CRLF lines and RFC
  4180 quoting, a text field starting with `=`, `+`, `-` or `@` prefixed with `'` so Excel doesn't run it; the Excel file is one sheet,
  "Ledger", written with write-excel-file (4.1.1). At most 100,000 rows: the Excel writer holds main while it works (about 3 s at
  100,000 rows, measured 2026-11-25), and main also runs the kill switch's key and tray.
- **Its lines** are `ledger: the ledger is exported (<n> rows)` and `ledger: the ledger export failed (<code>)`: never a path or a row.
- **The files stay on this PC,** and Claude never reads them (the data boundary, below).

**As built (the lots, the records phase's step 1).** Pure code in the core, not yet wired to the page (the backfill, the check and the
Records section's figures come next; Kenning's plan, "The records phase, in detail").

- **The lots** (`packages/core/src/ledger/lots.ts`, `buildLots`): per subaccount and market, first in, first out. The running position
  decides everything, never a fill's `action`: a fill toward YES first closes NO lots (each at the NO price, 1 less the YES price), then
  opens a YES lot with the rest; a fill toward NO the mirror. A fill's fee is split across the parts it touches by count, each rounded
  down to $0.000001, the remainder to the first part (Kenning's decision 65); a lot closed in part gives the closed part its share of the lot's
  open fee rounded down, the rest staying with the part still open (the owner, 2026-11-25). At a market's settlement every subaccount's
  lots close at the payout (YES at what a YES contract paid, NO at 1 less), with no close fee; a subaccount's own record's YES and NO
  counts are checked against its open lots. Fills with the same time keep the order they're given, chained by the position after each
  fill where every one of the tie carries it (the December dry run settles this against Kalshi's file). Integers only; BigInt for every
  product; never throws.
- **Nothing dropped silently:** an unreadable fill, a repeated trade ID, an unreadable settlement (a record whose count alone is
  unreadable still closes the lots, its count check skipped), a later record that disagrees, a count that doesn't match, and a lot opened
  after its market settled are each a problem in the result, for the Records section to show.
- **The rows and the summary** (`packages/core/src/ledger/form-8949.ts`): `form8949Rows(closed, year)` gives a tax year's rows (by the
  sold date in US Eastern): the description (count, market, side), the dates acquired and sold, the proceeds (less the close fee), the
  cost (with the open fee), the gain, and box C or F (F when sold after the acquisition date's anniversary); ordered by date sold, then
  acquired. Every lot it can't make a row of is returned in `leftOut` with its reason. `yearSummary` totals them, with the gain before
  fees and the split by box. `lotSettlements` reads Kalshi's settlement records into the lots' settlements (yes 1, no 0, a scalar
  result's `value`, a YES contract's payout in cents; docs.kalshi.com, Get Settlements, read 2026-11-25), naming the records it can't
  read and warning of counts it can't.
- **Account data:** nothing is logged; a problem, a left-out lot or a warning names a market or a record's key, for the page only.

**As built (the backfill, the records phase's step 2).** The core reads from Kalshi what the lots need and the ledger may lack, on the
owner's word (the Records section's button; Kenning's plan, "The records phase, in detail"). The code is `packages/core/src/ledger/backfill.ts`
(the run) and `backfill-deps.ts` (its reads and writes).

- **The fills.** Every fill Kalshi has from the records' start, 2026-01-01 00:00 US Eastern (decision 7; `ledger/records-start.ts`), from
  its live tier and then its historical one, all subaccounts at once (no subaccount is named, so Kalshi returns each one's), each tier read
  from one second before the start (`min_ts`). A fill timed before the start that Kalshi returns anyway is dropped from its page: not
  recorded, not counted, and its market not read. The fill catch-up is bounded at the same start, with the same exact cut: after a
  backfill and before its first stored mark it would read from the local midnight of the earliest fill's day, which on a PC west of US
  Eastern can be in 2025 ("As built (step 10a-i)", above). Each page is recorded as the fill catch-up records a fill (source
  `rest`, Kalshi's item as its raw text), and the store decides whether it is a repeat, an extra or a conflict ("As built (step 10a-i)",
  above). After each page, and again before the market list, the run waits for the ledger's write queue to empty, so a long history can't
  pile up in memory. A page that can't be read, a ledger that can't keep one or one whose queue doesn't empty in time fails the run; a page
  with items that couldn't be parsed records its readable fills and counts the rest as unreadable.
- **The market results.** For each market the ledger's fills name that has no `settlement` or `market-result` record yet, Kalshi's market
  is read, the live endpoint first and then the historical one. A result is kept as a `market-result` record: the key is the ticker, there is
  no subaccount, the time is the settlement time, and the JSON is improvedbroccoli's summary, `{ ticker, status, result, yes_payout, settled_ms[,
  settled_ms_from] }`, with `yes_payout` in $0.0001 (yes 10000, no 0, a scalar's settlement value). It is kept only for a finalized or
  settled market whose YES or NO result agrees with its settlement value (when Kalshi gives one). Kalshi's close time stands in for
  `settled_ms` only when Kalshi gives no settlement time, with `settled_ms_from: 'close'`; the settlement read then warns that the result is
  dated from the market's close. A market not settled yet, with no result or a void one, or that Kalshi doesn't have is skipped. The lots
  read a market result as a settlement of subaccount 0 with no counts: it closes every subaccount's lots in that market at its payout, and
  where a real settlement record exists too, the two are compared by payout only ("As built (the lots, the records phase's step 1)", above).
- **The counts the page shows:** fills read, new, unreadable; market results kept; markets skipped; market reads failed. A read that fails
  is counted and the run goes on; 5 failed market reads in a row stop the run (read again to continue), and a read that works resets the
  run of failures.
- **What it touches.** It only reads from Kalshi and only adds to the ledger: nothing it holds is changed. Its reads go at the background
  priority, behind the order path's. One run goes at a time, and it can be cancelled.
- **Account data:** nothing is logged; no line holds a fill, a ticker or a count.

**As built (the year's figures, the records phase's step 3).** The Records section shows a tax year's figures, worked out by the core
from the whole ledger each time they're asked for (`packages/core/src/ledger/records-year.ts`, `recordsYear`; Kenning's plan, "The
records phase, in detail", step 3; Kenning's decision 65). Nothing here sends an order or moves cash.

- **The lots.** Every production fill and the latest version of every record, as the ledger export reads them, go through the lots
  ("As built (the lots, the records phase's step 1)", above): the settlements from the settlement and market-result records, every lot,
  then the year's Form 8949 rows (by the sold date in US Eastern) and their totals. The figures are the number of rows (a lot closed in
  parts is several), the proceeds, the cost, the gain or loss with fees and before them, the fees, and the same by box (C short term, F
  long term), as exact dollar text: integers in $0.000001 turned to text, never a float and never rounded. The page shows each to the
  cent (half away from zero, for display only), with the exact figure on hover (the owner, 2026-11-25); so a total can differ by a cent
  from its boxes as shown.
- **Still open:** the lots opened by the year's end (US Eastern) and not closed by then, counted once each however many parts they closed
  in. They're in the year-end values, not the report.
- **Credits and rewards** are a line of their own (Kenning's decision 65 point 4), never in the lots: the credit history's items created in the year
  (US Eastern). Only an item whose `status` is `applied` is added; one that is `pending`, `failed` or `unknown` is counted beside it and
  not added, and one that can't be read is counted too. Kalshi's item (docs.kalshi.com, Get Credit History, read 2026-11-25) has
  `credit_id`, `type` (free text), `status`, `amount_dollars` (a fixed-point dollar string), `reason` and `created_time`; whether an amount
  can be negative isn't documented, so a negative one is added as it is.
- **Interest** is a line the owner types in from Kalshi's 1099-INT (the API shows none). It is kept in the ledger as a record of improvedbroccoli's
  own, kind `interest`, keyed by the year, its JSON `{ year, amount_dollars, entered_ms }` (dollars and cents as typed, or null when
  cleared); each save is a new version, and the latest is the one shown. Deposits, withdrawals and transfers aren't counted.
- **The problems:** everything the lots couldn't square in the whole history, in plain words: the year's lots left out of the rows, the
  lots' problems, the settlement records that couldn't be read and their warnings. The section shows how many and the first 200.
- **When it's worked out:** when the section opens, when the year is changed, on Refresh, when a records backfill the page saw running
  ends (done, failed or cancelled: a read that stopped may already have added fills), and after the interest is saved. The core reads the whole ledger each time (a few thousand fills take well under a second).
- **Account data:** nothing is logged; the figures and the problems are shown in the page only.

**As built (the Form 8949 export, the records phase's step 5).** "Export Form 8949…" in the Records section's year block writes the
year's Form 8949 rows to CSV, Excel or both, through the ledger export's dialog (Kenning's D66), named `form-8949-<year>` by default (Kenning's decision
67; Kenning's plan, "The records phase, in detail", step 5). The core builds the file (`packages/core/src/ledger/form-8949-export.ts`)
and main writes it (`apps/desktop/src/ledger-export.ts`, the same folder rules, temp files and "Show in folder").

- **The rows:** the year's Form 8949 rows ("As built (the lots…)", above), box C first, then box F, each by date sold, then acquired.
  The columns are Form 8949's: (a) the description (count, market, side), (b) the date acquired and (c) the date sold, mm/dd/yyyy US
  Eastern, (d) the proceeds, (e) the cost basis, (f) and (g) empty, (h) the gain or loss; then the box and the contracts.
- **Rounding (Kenning's decision 67):** each row's proceeds and cost basis to the cent, half away from zero, the gain their difference; then a
  blank line and the totals for box C, box F and in all, each the sum of its rows.
- **The files:** the CSV with a byte-order mark and CRLF, quoting only where needed, text cells guarded against formulas; the Excel sheet
  "Form 8949 <year>" with the header bold and kept in view, money as numbers to two decimals, the totals bold.
- **Nothing left out silently:** the dialog counts the year's lots that can't be rows and the other things the lots couldn't square
  (an unreadable fill or settlement record, a settlement that disagrees, lots open after their market settled), which can keep a lot
  out of the year; both are listed under the year's problems.
- **No tax advice;** the files stay on this PC and nothing from them is logged.

**As built (the check against Kalshi's file, the records phase's step 4).** The Records section checks a tax year's lots against
Kalshi's yearly transactions CSV, which the owner downloads from Kalshi's site (Kenning's plan, "The records phase, in detail", step
4; Kenning's decision 65). Main opens and reads the file (`apps/desktop/src/records-file.ts`: an Open dialog for .csv, 20 MB at most), the page
hands its text to the core, and the core reads and checks it (`packages/core/src/ledger/kalshi-transactions.ts`, the reader;
`records-check.ts`, the check). Nothing is written, and nothing from the file is logged or kept.

- **The reader.** The 13 columns by name, in any order (KVoo's notes from the owner's export, 2026-11-09: one row per closed lot, by
  Kalshi's first in, first out; money to 8 decimals, counts to 2; times ISO 8601 with a US Eastern offset; prices in the lot's own side's
  terms; a settled lot is a `trade` row at the settlement value with no close fee). A file without one of them isn't checked ("This isn't
  Kalshi's transactions file: it has no quantity_fp column."). A row that can't be read exactly (a count finer than 0.01, a price outside
  $0 to $1, a time without an offset), or whose `type` isn't `trade`, is listed by its line and not compared.
- **The year and the file's end.** Kalshi's rows and improvedbroccoli's lots belong to the year of their close (US Eastern). A file is taken to
  run to the end of the month of its latest close: improvedbroccoli's lots closed after that are counted apart, not compared. (Kalshi's Tax Info
  page is updated on the first morning of each month, but the file the owner downloaded on 2026-11-25 already held November's closes:
  the file is current when downloaded, so download it just before checking.)
- **Matching.** By market, side and count, then times to the second: first both times, then the open time alone, then the close time
  alone (a pair matched on one time is listed as different in the other); among lots with the same times, the one whose figures agree
  is taken first. A matched pair is different when its entry or exit price, open or close fee, or P&L before or with fees differs by
  more than $0.00001 (Kenning's decision 65 names the fees and P&L; the prices are held to the same), each named with both figures. Lots left
  unpaired are only Kalshi's or only improvedbroccoli's. A file with no row in the year compares nothing and says so.
- **Totals and credits.** The year's P&L with fees, before fees, and the fees, by Kalshi's rows and by improvedbroccoli's lots (to the file's end),
  agreeing when each is within $0.01 (Kenning's decision 65). Beside them, the year's applied credits to the file's end and Kalshi's total plus
  them: what Kalshi's Tax Info page should show (Kenning's decision 65 point 4), with a word when a credit record couldn't be read.
- **Subaccounts.** Kalshi's file names a subtrader UUID, not a subaccount number, so matching ignores the subaccount; the result shows,
  for each UUID, the subaccounts of the lots its rows matched. Each subaccount has its own UUID, and two of the owner's shared their
  first 8 characters, so the page shows the first 8 and the last 4, and the whole UUID on hover.
- **The result** on the page: the counts (matched, different, only Kalshi's, only improvedbroccoli's), the totals both ways, the credits, the
  subtraders, the rows not compared, and the lots that need a look (the first 500, with what differs). Matched lots are counted, not
  listed (the owner, 2026-11-25).
- **The owner's first check** (2026-11-25, the 2026 file downloaded that day): every row read, every row matched on both times to the
  second with every figure within $0.00001, and the totals within $0.01; nothing only Kalshi's or only Kenning's. So Kalshi's times and
  Kenning's fills and settlements agree to the second, and its 8-decimal fees and P&L agree with the lots' $0.000001. Still to see on
  the fuller files of December and January: fills with the same time (how Kalshi orders them decides which fill closes which lot).

**As built (step 6c).** The ledger is backed up once a day while improvedbroccoli runs, and the newest 3 daily backups are kept, besides any older one holding rows the ledger lacks. *(KaDesk's decision 21 point 4; KaDesk's decision 22 point 5; KaDesk's decision 24 point 1)*

- **When.** The core checks 2 minutes after start and then every hour. A backup is made when no daily backup was made in the 24 hours before, judged by the UTC time in the backups' names: so about once a day while improvedbroccoli runs, and a couple of minutes after a start when the last one is more than a day old. A name whose time is later than now (left by a clock that has since gone back) doesn't count. A check while the ledger isn't ready does nothing, and the next hour tries again.
- **How.** The ledger's worker makes the copy, a consistent snapshot of the file (`VACUUM INTO`), into `<data>\<environment>\ledger-backups\ledger-daily-<UTC stamp>.db.partial`, created exclusively. It flushes the copy to disk and checks it read-only: SQLite's `quick_check`, and as many fills, kept copies and records as the live file. Only then is it renamed to `ledger-daily-<UTC stamp>.db`.
  - A copy cut short (the worker stopped part-way, the PC lost power) stays a `.partial`. It's never taken for a backup, and the next backup deletes it.
  - A copy that can't be made or fails its check is deleted, the ledger is unchanged, and the next hour tries again.
- **Keeping 3.** After a backup is made, the oldest daily backups are deleted, keeping the new one and the 2 newest others by the time in their names. A name whose time is later than now (made while the clock ran ahead) ranks as the oldest, so a clock fault never crowds out the real history. **But only what the ledger holds is deleted:** a backup beyond those 3 is deleted only when the ledger holds every row of it. A fill or a kept copy is held when the ledger has a copy of that trade with the same facts (the required ones exactly, the time to the second, and each optional one the backup's copy has), in either of its fill tables; a record when the ledger has the same kind, key and text (its receipt time isn't part of it). One with a row the ledger lacks is kept, and so is one that can't be read or has a table improvedbroccoli doesn't check, since then it can't be told; if the folder can't be listed, none is deleted. The two newest others are checked too, though never deleted, so the line comes from the first day. The line says so (KaDesk's decision 24 point 1, as the fresh-eyes review refined it: a count alone could catch up while particular rows stay missing). The ledger only grows, so a missing row means the file was replaced or damaged (an older backup restored by hand, say), and the kept backups may be the only copies of those rows. They are kept until the ledger holds their rows, or until the owner moves them aside by hand; a record whose version the ledger never saw again keeps its backup for good. The migration backups (`ledger-v<n>-before-v<m>-<stamp>.db`) are kept apart, 3 of their own, and neither kind's pruning touches the other.
- **Fills during a backup.** The worker does one thing at a time, so a fill that arrives while it copies the file waits, in order, and is written right after. The copy's time grows with the file, and so does the check of the older backups before any is deleted (each row of each looked up in the ledger: about 3 seconds per million rows, measured 2026-11-18). If the worker is stopped at its time limit after the copy was renamed, the backup is made though the line says it could not be; the next backup redoes the check. The worker has 2 minutes to finish a backup (10 seconds for any other call), counted from when it answered the call before. Past that it's taken as stuck, stopped and restarted, and the fills waiting are sent again.
- **A backup at shutdown.** If a backup is running when improvedbroccoli closes, fills waiting behind it may not be written within the shutdown's bound. The line `ledger: <n> fills not yet written at shutdown` says so. From step 10a-i the fill catch-up reads them again over REST at the next start; the raw recording of the private feed keeps them too.
- **Ready during a backup.** The ledger counts as ready while a backup holds the worker (up to 2 minutes, if the worker is stuck). Fills wait in memory, in order, and none is lost while the core runs, but a core crash in that window leaves them in the raw recording, and from step 10a-i the fill catch-up reads them again over REST at the next start. The gateway (step 9) should allow for this when it asks whether the ledger is ready.
- **Restoring a backup** (not yet tried by hand). With improvedbroccoli closed, move `ledger.db`, `ledger.db-wal` and `ledger.db-shm` aside together (a backup is a plain file without a write-ahead log, and an old `-wal` left beside it could damage it), then copy the chosen `ledger-daily-<stamp>.db` (never a `.partial`) to `ledger.db`. The name's time is the core's clock when the backup was asked for, in UTC to the second, and the content is as of a moment later. Whatever came after it is missing from the restored file: the hourly reader reads Kalshi's account records again, and fills come back from the raw recording or step 10a-i's REST catch-up (which reads from the restored file's stored mark, an older one, so it reads more, never less). The newer backups hold rows the restored file lacks, so they are kept (KaDesk's decision 24 point 1) until it holds every one of their rows; move them aside by hand once they're no longer needed.
- **The lines** are `ledger: the daily backup is made`, `ledger: the daily backup is made; older backups were kept, since the ledger may lack some of their rows`, `ledger: the daily backup could not be made; trying again next hour` and, from the core, `ledger: the daily backup could not be started`. None holds a path, a file name or an error's text. The lines are in [desktop.md](desktop.md).

## Units

- **Integers throughout.** Prices are held in $0.0001, counts in 0.01 contracts and money in $0.000001, since fees, settlements and the cost of fractional contracts carry six decimals. Kalshi sends prices to 4 decimals and, on some markets, counts to 2. Counts can be fractional, so they're never read as whole numbers. *(KaDesk's plan, "The money path"; from KVoo's `money.ts`)*
- **No floating point in a ledger figure.** A sum, a share of a fee or a profit is computed on the integers. *(KaDesk's plan, "The money path")*
- **Kalshi's own lots use 8 decimals.** Its yearly transactions CSV carries money to 8 decimal places, and a fill's fee is split across the lots it opens or closes in proportion to their counts. That's finer than $0.000001, so how the ledger splits and rounds a fee is open for phase 3 (phase 1 stores each fee exactly as received); see the open questions. *(KVoo's research notes, "Cash and account records")*
- **Times.** Kalshi's transactions CSV gives times in US Eastern with an offset, and its activity export gives UTC. The ledger stores exact UTC instants, and a report dates each trade in US Eastern time, as Kalshi's statement does. *(KaDesk's decision 22 point 10; KVoo's research notes)*

## The yearly summary and CSV export (phase 3)

- **FIFO.** Lots are matched first in, first out, to match Kalshi's own profit-and-loss method, which includes fees and rebates. *(KVoo's D31)*
- **A summary for each tax year.** Realized profit and loss, with and without fees, from closed positions. A lot closed by settlement closes at the settlement value: $0 for the losing side and, presumably, $1 for the winning one, with no close fee. *(KVoo's D31; research notes, unverified for the winning side)*
- **Credits and rewards are separate lines.** The credit history is stored as received (see above); Kenning's decision 65 point 4 makes them a
  line of their own, the applied credits of the year ("As built (the year's figures, the records phase's step 3)", above). *(KVoo's D50)*
- **A CSV export,** one row per closed lot, from the same integers, with the columns below (Form 8949's). KVoo's export was meant to match Kalshi's CSV row for row, which has 13 columns: subaccount, type, quantity, market, side, entry and exit prices, open and close fees, realized profit with and without fees, and the close and open times. improvedbroccoli's export follows Form 8949 instead. *(KaDesk's decision 22 point 9; KVoo's D31; research notes)*
- **The lot report's order and columns.** *As built in the records phase's step 5 (Kenning's decision 67): Form 8949's columns (a) to (h), box C
  first, each row to the cent, dates mm/dd/yyyy; "As built (the Form 8949 export…)", above.* As first set: lots are listed by date sold, then date acquired. The columns are: the description (the market and the side), the lot size, the date acquired, the date sold (the settlement date for a lot held to the result), the proceeds (less the sale's fee; $1 or $0 a contract at settlement, with no fee), the cost basis (with the buy's fee; a partly closed lot carries its share), the gain or loss, and short or long term (Form 8949's box C or F, since no 1099-B is issued). Lots are matched first in, first out, per market and side, as Kalshi's own statement is. A close made by buying the other side is told apart by the position after the fill, and a settlement's fee figure (the trade fees already paid) is never counted again. *(KaDesk's decision 22 point 9)*
- **Dates are US Eastern.** The report dates each trade in Eastern time, so it reconciles line for line with Kalshi's statement and transactions file; the ledger stores exact UTC instants. *(KaDesk's decision 22 point 10)*
- **Year-end values.** From 2026-12-31, at each calendar year's end (23:59 US Eastern on 31 December) every open position is recorded with its count, its cost, and Kalshi's last trade, bid and ask for its market, for Section 1256's year-end valuation; a missed year's end is recorded late (see "As built (step 6b)", above). *(KaDesk's decision 22 point 7; KaDesk's decision 23 point 2)*
- **The 2026 return** (KaDesk's plan, now replaced: Kenning's decisions 64 and 65 make the full 2026 report the records phase's work, with the
  whole year backfilled from Kalshi; Kenning's plan, "The records phase, in detail"). As KaDesk first had it: production orders start after phase 1's gate (about 2026-12-07). If 2026's production fills go beyond the gate's one far order and one 1-contract fill, the lot report is brought forward from phase 3, as a CSV with totals and no screens, ready by 2027-01-31 and checked against Kalshi's own statement. Otherwise the 2026 return uses Kalshi's statement and transactions file, cross-checked against the ledger's records. *(KaDesk's decision 22 point 8)*
- **No tax advice,** in the summary or the export. *(KVoo's D31)*
- **Performance measures** (closing line value, which is the fill price against the last price before the event starts; the share of trades that beat it; return and win rate) were part of KVoo's ledger. KaDesk's plan doesn't list them for phase 3, so adding them needs the owner's approval. *(KVoo's D48 point 16; KaDesk's plan, "Phases")*

## Reconciliation against Kalshi's statement (phase 3's gate)

- **The gate:** the ledger reconciles with the Kalshi statement for every fill so far. *(KaDesk's plan, "Phases")*
- **What the statement is.** Kalshi's yearly profit-and-loss figure on its Tax Info page, under Account, with a download of its transactions CSV for each year. It's on Kalshi's website only, not in the API, and it updates on the first morning of each month, so a mid-month statement lacks recent trades. *(KVoo's research notes, "Tax reporting"; unverified for Kenning)*
- **What it includes.** Kalshi says its figure is realized profit and loss, from closed positions, with fees and any credits or rebates received. It doesn't mention interest. So the year's credits (from the credit history) are added to the ledger's trade profit before comparing, and any interest is left out. That adjustment is untested: KVoo's notes say the transactions CSV excludes credits, so the page and the CSV may differ by them. In one year of KVoo's owner's records, the page equalled the sum of the transactions CSV exactly, to the cent. *(KVoo's D31, KVoo's D50, research notes)*
- **How it's compared.** Fill by fill where Kalshi's CSV allows it. The CSV has no order or fill IDs, so rows are matched to the ledger's fills by market, side, quantity and time, and the CSV's subaccount ID is a UUID that has to be mapped to a subaccount number. *(KVoo's research notes)*
- **Differences.** KVoo's design was a view that reconciles against the statement. *Set by Kenning's decision 65 and built in the records phase's
  step 4* ("As built (the check against Kalshi's file…)", above): each lot within $0.00001, the year's totals within $0.01. *(KVoo's D31; KaDesk's plan, "Phases")*
- **Statements are the owner's files,** downloaded from Kalshi's site. They stay on the owner's PC and never go to an AI tool (data boundary, below).

## The data boundary

*(CLAUDE.md, "Data boundary"; KVoo's D17 and KVoo's D30)*

- **Local only.** The ledger's file, its backups, the recordings and the exports stay on the owner's PC. Nothing from them goes to the repo, to CI or to a hosted service.
- **Claude doesn't read or upload the ledger in bulk.** That covers the database, the exports, and Kalshi's statements and CSVs. Tests and checks run against Kalshi may be read.
- **Committed test data is synthetic.** Fills, settlements, fees, statements and any import's sample files are invented. The owner's real file never goes to an AI tool or into test data.
- **Logging records events and errors, not data contents.** Detailed logging of ledger rows sits behind a debug switch and goes to a local file only.
- **No keys in a record.** No key, signature or auth header is ever stored in or exported from the ledger.

## Open questions

Each of these is for the owner, and none is decided here, except where marked as answered (KaDesk's decision 22, Kenning's decision 65). All are for phase 3; phase 1 only stores the data, as Kalshi sends it.

1. **How are rewards, interest and transfers processed?** *Answered by Kenning's decision 65 point 4:* credits and rewards are a line of their own,
   added to the trade P&L only when comparing with Kalshi's yearly figure; interest is a line the owner types in from Kalshi's 1099-INT;
   deposits, withdrawals and transfers are left out; none enters the Form 8949 lots. (As first asked:) Phase 1 stores the credit, deposit, withdrawal and transfer records exactly as received (KaDesk's decisions 15 and 23). KVoo's D31 and KVoo's D50 showed rewards and interest as separate lines, and phase 3's funding manager makes transfers (KaDesk's decision 10); a balance reconciliation may need them. *Phase 3.*
2. **Does improvedbroccoli import Kalshi's yearly transactions CSV and its activity export?** *Answered by Kenning's decision 65:* the transactions CSV
   is read for the check (points 2 and 3), never as a source of lots; the 2026 fills and settlements are backfilled from Kalshi's API
   (point 1), so the activity export isn't imported. (As first asked:) KVoo did, to fill what the API doesn't give, and found interest only possibly there. KaDesk's plan doesn't mention imports, and the owner's real files can never go to an AI tool, so any import is built from synthetic samples. *Phase 3.*
3. **How are fees split and rounded?** *Answered by Kenning's decision 65 point 3:* in proportion to the lots' counts, in $0.000001, the remainder
   to the first lot; a lot matches Kalshi's row within $0.00001, the year's totals within $0.01. (As first asked:) KVoo split each fill's fee across its lots at 8 decimals to match Kalshi's CSV. improvedbroccoli's money unit is $0.000001, which can't hold 8 decimals exactly, so the two disagree. Either the unit, the split or the matching tolerance has to give. Phase 1 stores each fee exactly as received. KaDesk's decision 22 point 9 says a partly closed lot carries its share of the buy's fee; the split's rounding stays open. *Phase 3.*
4. **Which time zone sets a tax year's edges?** *Answered by KaDesk's decision 22 point 10:* a report dates each trade in US Eastern time, and the ledger stores exact UTC instants. Kalshi's CSV uses Eastern too, so the report reconciles line for line.
5. **Is the CSV export's column set Kalshi's 13, or improvedbroccoli's own?** *Answered by KaDesk's decision 22 point 9:* the columns follow Form 8949, as listed above. Row-for-row matching against Kalshi's CSV is by market, side, quantity and time, as above.
