# The track record

*Carried from fluffyfiesta at improvedbroccoli's fork (decision 3). "improvedbroccoli" replaces fluffyfiesta's name where this describes the app, and fluffyfiesta's decisions are cited as such. The dated events before 2026-11-29 it records (the owner's checkpoints, the production checks and runs) were fluffyfiesta's.*

*Phase 2 (Kenning's plan, "Phases"; KaDesk's decision 64). The core's side is copied from the older project's tested code (KaDesk's decision 4, [import.md](import.md));
the core's wiring, main's test switch and the window's panel are built on it. This file states the rules the copied code relies on (KaDesk's decision 9
point 3).*

The track record keeps, for each event of a followed series, what the market said at set times before the close (a **snapshot**), and
later compares it with how the event settled (its **outcome**). Snapshots can't be fetched again from Kalshi, so they are kept twice; the
outcomes are read from Kalshi each time and never stored.

## When a snapshot is taken (`packages/core/src/track/horizons.ts`)

- **The horizons** are set by the series' frequency, in seconds before the close, and always end with a last quote 30 s before it
  (`BY_FREQUENCY`): fifteen-minute and hourly series, daily, weekly, and monthly, quarterly and annual series (the longest set). Any other
  frequency (`one_off`, `custom` and the rest) takes the longest set.
- **An event's close is its markets' earliest close, and its open their latest open.** A horizon before the open, or at or after the
  close, is skipped; one exactly at the open is kept (`eventClose`, `eventOpen`, `plannedHorizons`).
- **A test override** (`parseHorizonOverride`): whole seconds, comma-separated, at most 10, deduplicated and largest first; anything
  else gives none. The caller honours it only in a run against the simulated Kalshi.

## What a snapshot holds (`snapshot-builder.ts`)

- **One fresh read of the event**, priced by the event grid's own code (`buildEventView`), with the ladder's best bid and ask, so a
  snapshot can't disagree with the grid. It always uses the power method, the default value settings and no account, whatever the
  grid shows.
- **The last trade price is never used.** A market whose spread is too wide gets no probability: the snapshot keeps its quotes only.
- **The method** is `power` (proven), `reference` (a threshold ladder) or `quotes` (withheld); the quotes are kept whatever the pricing
  said. A pricing error fails the snapshot, to be tried again; it is never kept as quotes only.
- **A snapshot not observed** (the event had closed, or the read failed) says why (`closed` or `read-failed`) and holds nothing else.
- The horizon's close time is the event's earliest market close. A bracket event with no past results stays unproven.

## Where snapshots are kept (`snapshot-file.ts`; guarded, KaDesk's decision 64 point 2)

- **Twice:** in the market-data store's snapshots table and in an append-only file, `snapshots.jsonl`, in the same folder. At start
  each rebuilds the other (`reconcile`): the file's rows the store lacks are inserted, 500 at a time (the first of duplicate keys wins),
  and the store's rows the file lacks are appended, 500 at a time. Nothing is deleted from either.
- **The file is only ever appended to,** one JSON line per snapshot, flushed to disk (fsync) before the append returns, and never pruned.
  Appends run one at a time; a failed one fails only itself. A torn last line (no newline at the end) gets a newline first, so it stays
  whole and the next snapshot starts its own line.
- **Reading streams the file line by line** (a single string over about 512 MB can't be built), split on `\n` only; an unreadable line,
  and a byte-order mark at the start, are skipped and counted.
- **The logs carry counts only,** never a path or a snapshot's contents.

## When the snapshots are read (`snapshot-service.ts`)

- **The plan:** the followed series are listed every 15 minutes, and each open event's horizons are armed as timers (each at most 6 h
  long, rearmed as it runs out). A pass that fails is tried again after 60 s.
- **A read** may start from its horizon to 10 s after it, never at or after the close; a failed read is tried again every 2 s within
  that window, then saved as not observed (`read-failed`). At most 4 reads run at once, the others waiting in order. A horizon already
  more than 10 s past when its timer fires is saved as not observed (`closed`) without a read.
- **`closed` means improvedbroccoli wasn't watching:** a horizon before the service started gets it, and so does one whose timer fires over
  10 s late with no read made (the PC slept); one that passed while it ran and was read and failed is `read-failed`. Missed horizons are recorded only for followed series, and only for horizons after the follow began.
- **Nothing is lost to a failing dependency:** a series or event whose check throws still counts as wanted, a store check that fails
  counts as not stored, and a not-observed row that fails to save is kept and tried again at the next pass (a stop clears it).
- **Its logs** are fixed phrases and one count (`series listing partial: N skipped`): never a ticker, a path or an error's text. A
  failed save logs `snapshot attempt failed` or `not-observed row failed`.

## Outcomes (`outcomes.ts`) and the record the window reads (`track-record-reader.ts`)

- **Outcomes are read from Kalshi when asked, never stored,** in two tiers: the settled markets since a time (live, every page, 1000 a
  page), then the older ones by ticker (historical; at most 200 tickers and 4000 characters a request: 400 tickers gave HTTP 414). Each
  tier stops at 50 requests, and then says `partial` if anything is still unread. Kalshi lists newest created first, not newest closed,
  so the live tier never stops early on the order of its pages. A tier that fails fails the read, so an event that looks unsettled is
  never scored.
- **An event's settled value** is the exact decimal all its markets agree on; it is none if a market states none or a non-number, if
  two differ, or if it isn't a finite number. A result is `yes`, `no` or none.
- **The record for a series** (the window's `track-record` request): the newest 5000 snapshots from the store, with `truncated` when
  there were more; a stored row that isn't a snapshot is left out and counted (`skipped`), with one line per read. An event's outcome is
  asked for only an hour after its latest recorded close; the live tier starts at its observed snapshots' earliest time, and the
  historical tier is asked by the tickers its snapshots name. Outcomes that can't be read come back as `failed` with the snapshots still
  returned (before the REST client exists that is so only when an event is old enough to ask about; with none, Kalshi isn't asked and
  the answer is `read`); a store that can't be read fails the request. The reads run at interactive priority.
- **The core gives the reader to every data channel while the storage exists** (after a good `init`, until the shutdown begins); with no
  storage the channel answers "the track record is not available". A store read made while the storage's worker is down is answered
  "storage is not running"; before the REST client exists the outcomes come back `failed` (only when an event is old enough to ask
  about) and the snapshots still go out. The reader's
  line about unreadable rows names the series, and a ticker never goes to the log, so the core logs a fixed phrase instead
  (`track record: stored rows that could not be read were left out`); the count reaches the window as `skipped`.

## Wiring it into the core (`snapshot-wiring.ts`, started from `core-control.ts`; main's switch in `snapshot-horizons-switch.ts`)

- **`startSnapshotTracking`** takes the pricing client (with `eventsWithMarkets`), the resolutions, the store's snapshot methods
  (`snapshotKeys`, `snapshotRows`, `insertSnapshots`), a `SnapshotFile`, the followed series store, the live events
  (`openEvents`, `onOpenEventsChange`) and the test override (`horizonOverrideFromArgv`: `--improvedbroccoli-snapshot-horizons=`, honoured only
  against the simulated Kalshi; main's side of that switch is below). It retries each of its steps itself,
  reconciles the file and the store once, then starts the service. It returns `stop` and `flush`: at shutdown `stop()`, then
  `await flush()`, then wait for the file's queue.
- **The snapshot file's folder is the store's own,** the per-environment market-data folder (`marketDataDir(dataDir, environment)`,
  the folder the core already holds for its stores), never the shared one, so a snapshot of another environment can never be reconciled into the production
  store: the file itself doesn't check the environment, the store does. The core's wiring test pins it.
- **Its logs** are fixed phrases and the reconcile's three counts; every error is dropped, never logged.
- **The listing** asks Kalshi for each followed series' `unopened` events, then its `open` ones, 200 a page (Kalshi's page maximum for
  events: unverified here); a full page counts one event as skipped, so the series' jobs are kept rather than dropped.
- **A read's window is judged on the read's own time** (`readAt`), not the clock when it's checked: a read at or after the earlier of
  the job's close and the read's own close, or more than 10 s after its horizon, is too late (`SnapshotTooLate`). The read's own close
  counts because a market that can close early may move its close earlier (Kalshi's `can_close_early`: unverified here). The row's key
  keeps the job's close.
- **Past results** (for proving a bracket event) come from the event views' own store (`EventLive.pastResultsFor`, the shared
  `PastResultsCache`), so a series is read once a run whoever asks first, a view or a snapshot (since 2026-11-27; each kept its own
  before). A failed read is read again at the next ask; a read already in flight when a snapshot asks (the listing's or a view's) that
  fails gets one more try; and a failed read fails the attempt rather than giving an unproven snapshot. The pricing's reads run at
  background priority.
- **A snapshot is saved to the file and the store side by side;** its key is taken before the first wait, so a not-observed row can't
  take it. A refused file line or store row is tried again every 60 s; at shutdown the file gets one last try (a store row refused then
  is added from the file by the next start's reconcile).
- **How the core starts it (`startTracking`).** Once a run: after a good `init` and before a shutdown, when the storage is all up,
  its writer and its reader (the reconcile reads the store through the reader, which starts after the writer), and the event service
  exists, whichever comes last (each of those two calls tries). It is given:
  - the REST client (`trackClient`), looked up at each call, every read at the background priority whatever the wiring asks: snapshots
    are taken whether or not a panel is open, and the owner's reads go first (a read before the client exists is refused with a fixed
    line, and the tracking tries again);
  - the event service's own resolutions (the snapshots are priced as the grid is) and its open events and their changes;
  - the store's snapshot methods (`snapshotKeys`, `snapshotRows`, `insertSnapshots`) through the storage;
  - a `SnapshotFile` in `marketDataDir(dataDir, environment)`, the followed series store, the test switch and the core's log.

  A build that throws is one fixed line (`snapshots: the tracking could not be started`) and isn't tried again; the core goes on.
  Without an event service (it failed to build) no snapshots are taken.
- **How the core stops it.** `stop()` runs in the shutdown's synchronous step, ahead of the event service it listens to, so no listing
  or read starts after it. The storage's chain then flushes it (`flush()`, then the file's own queue) beside the recorder's stop and
  the catalog's wait, and waits for that before the storage stops, but for at most 2 s from the flush's start
  (`SNAPSHOT_FLUSH_WAIT_MS`, `flushTrackingBounded`): a snapshot in flight gets its line and its store row in that time, because
  Kalshi can't give a snapshot back, but a stuck file (a virus scanner, a full disk) costs its last lines, not the storage's clean stop
  (the next start's reconcile rebuilds each copy from the other). A stop or flush that throws is one fixed line (`snapshots: the tracking could
  not be stopped cleanly`, `snapshots: the file could not be flushed`); each runs once.
- **Main's side of the test switch** (`apps/desktop/src/snapshot-horizons-switch.ts`, used in `main.ts`): `IMPROVEDBROCCOLI_SNAPSHOT_HORIZONS`
  becomes `--improvedbroccoli-snapshot-horizons=<value>` in the core's fork arguments, only against the simulated Kalshi and only when the value is
  digits, commas and spaces, 1 to 100 characters; any other value is dropped whole. So a variable left in the environment can't change
  what a real run records, and the core still checks the list itself (`parseHorizonOverride`). The core holds the same switch text and
  imports nothing from the desktop app; main's test reads the core's file and pins the two equal, and reads `main.ts` to pin that the
  arguments reach the fork.
- **`snapshot-format.ts` and `snapshot-wiring.ts` are guarded too** (the owner's choices, 2026-11-22): the format decides what counts as
  a readable line and builds the rows both copies are made from; the wiring's save, retry and flush decide whether a snapshot reaches
  both copies.

## The window's side (`packages/ui/src/TrackRecordPanel.tsx`, `TrackRecordFigures.tsx`, `track-record-model.ts`, `track-record-cache.ts`, `track-record-labels.ts`)

- **The section** (`track-record` on the page, no props) shows the series of the event its own search box (the market picker) opens;
  it follows no other view. The toolbar holds the series' ticker, the follow toggle (the ladder's: one shared list), a **Horizon**
  select and **Refresh**. The select appears once the record has snapshots and lists the horizons they hold, largest first; it opens
  on the smallest horizon with an observed snapshot of a settled event (else the smallest), and the owner's pick stands while the
  series has that horizon.
- **When it reads:** when the panel opens, when its series changes, on Refresh, and again after a replaced core; not otherwise, because
  the record changes only as snapshots are taken and each read costs Kalshi calls for the outcomes. Refresh is off while a read runs,
  and says "Reading…" when it replaces a record already shown, and a Refresh after a failure shows it reading too. A read refused with
  "the track record is not available" (the core's track record isn't ready yet, as right after a restart) is asked again by itself after
  5 s; any other refusal waits for Refresh.
- **What it says instead of figures** (one line, `data-state`): no event yet, reading the event, the event refused (the core's words and
  "improvedbroccoli is trying again."), the event not found, reading the record, the read refused ("Try Refresh", or "improvedbroccoli is trying again."
  for the not-ready refusal above), no snapshots yet (with a follow
  toggle), none readable, no settled events at this horizon, and outcomes Kalshi couldn't be read. Notes under it: a refresh that failed
  (the last read stays shown), more snapshots than one read holds (`truncated`: the figures cover the newest) and outcomes partly read.
- **The figures** are drawn as SVG from the model's maths, each saying how many events it rests on: the implied range of each settled
  event against its value (the newest 60 events; the rest are counted), the PIT histogram, reliability by price decile, the width
  ratio, and the Brier and log scores. Under them are the counts: the series' snapshots and those at the horizon, observed and not
  observed (closed, read failed), settled and not, what each figure used, and the unreadable rows, repeated snapshots of an event whose
  close moved, and events the PIT and the log score left out.
- **Nothing is saved** (Kenning's decision 41): the section starts empty at each start, and its event and selected market are not kept. The
  record and the horizon picked aren't kept either: a reload reads the record again.
- **What the panel keeps of each series' answer** while it is open: an answer whose outcomes were read (`read`) or mostly read
  (`partial`), never one that says `failed` (that one is worth asking again), and never one with no snapshots (so following a series
  and coming back reads again). An answer is kept at most 5 minutes. Refresh reads again past what is kept; a refresh that
  comes back `failed`, or is refused, drops the older answer too. A replaced core drops everything.
- **The series shown is held across an event change** while the new event's ticker still starts with the series and a dash (a ladder
  stepping through a day's events), and let go of when the view names another series, says the event doesn't exist, or its
  subscription failed.
- **No snapshots but unreadable rows** (`skipped` above 0) is "none readable", not "no snapshots yet": following the series wouldn't
  bring them back.
- **After a failed outcomes read nothing is called settled:** the events are "with no outcome read" (`failed`) or "not settled yet or
  not read" (`partial`), never "not settled yet" alone. The no-settled headline says when no snapshot was observed at the horizon
  (there is nothing to settle), and after an outcomes read that failed or stopped short it never says "not settled yet" alone either.
- **A followed series with no snapshots** says improvedbroccoli takes its first snapshot at the series' next horizon.
- **A horizon is shown in the largest unit that holds it exactly:** 86400 s is "1 day", 5400 s "90 min".
