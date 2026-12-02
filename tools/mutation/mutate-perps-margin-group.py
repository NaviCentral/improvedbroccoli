"""Mutation checks for the perps start and the margin group, part 5d-3, a guarded path: each entry changes one thing, and the named tests
must then fail.

Covers packages/core/src/perps/margin-group-keeper.ts (tests: margin-group-keeper.test.ts) and packages/core/src/perps/start-up.ts (tests:
start-up.test.ts): the perps phase's step 5d-3 (decisions 39, 40 and 44, the owner's 78a and 83a; docs/perps-gateway.md, "5d-3: the start
and the margin group"). The entry part's side (`no-order-group`, `starting`) is mutate-perps-gateway.py's; main's saving of the group is
mutate-order-group-reports.py's, mutate-order-groups-file.py's and mutate-order-groups-holder.py's. What the entries aim at, one per rule
whose failure would cost the most:
- the keeper: the group's limit (decision 40); a group carried only once main has saved it, and not while the feed says it is triggered;
  a held group used at once and checked once, replaced only on Kalshi's "not found"; a make reported until saved, tried again after a
  failure, one at a time, and again when the keys change; a group the feed says deleted replaced; nothing after `stop()`;
- the start-up: only orders carrying one of the app's groups are cancelled (decision 39, 78a), the held group and the current one both;
  with no group nothing is read or done; both markets, every page, and a read that isn't whole leaves it not done; a cancel counts only
  when Kalshi confirms it or finds the order gone; another round follows; `done()` turns true only when it is done; nothing after
  `stop()`.

Not entries, on purpose: the log lines' wording; the defensive catches around the logger, the timers and the options' getters; the cap on
the keeper's retry wait and the start-up's round gap (a slower or faster retry costs nothing).
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, NL, sub

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
K = 'packages/core/src/perps/margin-group-keeper.ts'
KT = 'packages/core/src/perps/margin-group-keeper.test.ts'
S = 'packages/core/src/perps/start-up.ts'
ST = 'packages/core/src/perps/start-up.test.ts'
B = 'packages/core/src/perps/bare-positions.ts'
BT = 'packages/core/src/perps/bare-positions.test.ts'

M = [
 # ==== the keeper
 # ---- the limit (decision 40)
 ('limit: the group is made at another limit', K, "made = await o.orders.createGroup(MARGIN_GROUP_LIMIT, { subaccount: account });", "made = await o.orders.createGroup(MARGIN_GROUP_LIMIT * 10, { subaccount: account });", [KT]),
 # ---- what entries carry (83a)
 ('carry: a group main has not saved is carried', K, "groupId: () => (!stopped && saved && !triggered && id !== undefined && accountNow() === groupAccount ? id : undefined),", "groupId: () => (!stopped && !triggered && id !== undefined && accountNow() === groupAccount ? id : undefined),", [KT]),
 ('carry: a group the feed says triggered is carried', K, "    if (!triggered) {" + NL + "      triggered = true;", "    if (!triggered) {", [KT]),
 ('carry: a reset group stays held back', K, "        if (!triggered) return;" + NL + "        triggered = false;", "        if (!triggered) return;", [KT]),
 ('carry: a stopped keeper still gives its group', K, "groupId: () => (!stopped && saved && !triggered && id !== undefined && accountNow() === groupAccount ? id : undefined),", "groupId: () => (saved && !triggered && id !== undefined && accountNow() === groupAccount ? id : undefined),", [KT]),
 # ---- main's save
 ("saved: a save of another group's ID counts", K, "    if (stopped || id === undefined || savedId !== id || saved) return;", "    if (stopped || id === undefined || saved) return;", [KT]),
 ('saved: a save with no group counts', K, "    if (stopped || id === undefined || savedId !== id || saved) return;", "    if (stopped || savedId !== id || saved) return;", [KT]),
 # ---- the held group
 ('held: a held group is not used until it is saved again', K, "      groupAccount = account;" + NL + "      saved = true;" + NL + "      log('margin group: the group main holds is used; it is checked');", "      groupAccount = account;" + NL + "      log('margin group: the group main holds is used; it is checked');", [KT]),
 ('held: a held value not of the form is used', K, "    if (isGroupId(held)) {", "    if (typeof held === 'string' && held !== '') {", [KT]),
 ('held: the held group is never checked', K, "      go(() => check(kept, account));", "      void kept;", [KT]),
 ("check: any 404 replaces the held group", K, "    } else if (read?.kind === 'not-found' && (read.code === 'order_group_not_found' || read.code === 'not_found')) {", "    } else if (read?.kind === 'not-found') {", [KT]),
 ("check: a plain not_found keeps the held group", K, "(read.code === 'order_group_not_found' || read.code === 'not_found')", "(read.code === 'order_group_not_found')", [KT]),
 ('check: a check that throws replaces the held group', K, "      read = { kind: 'failed', code: 'unreadable' };", "      read = { kind: 'not-found', code: 'not_found' };", [KT]),
 ("check: an answer for a group replaced meanwhile acts", K, "    if (stopped || id !== target || groupAccount !== account) return;", "    if (stopped || groupAccount !== account) return;", [KT]),
 ('check: a check refused locally is not made again when the keys change', K, "        checkWaits = true;" + NL, "", [KT]),
 ('check: a key change during the check is lost', K, "        if (checking) keysChangedInCheck = true;", "        if (checking) void 0;", [KT]),
 # ---- making and reporting a group
 ('make: a group made is not reported', K, "      log('margin group: a group is made; main is to save it');" + NL + "      sendReport();", "      log('margin group: a group is made; main is to save it');", [KT]),
 ('make: the report is not repeated until saved', K, "    reportTimer = later(sendReport, REPORT_AGAIN_MS);", "    void REPORT_AGAIN_MS;", [KT]),
 ('make: the report does not name the group it replaces', K, "      else o.report(id, replaces);", "      else o.report(id);", [KT]),
 ('make: a made answer with no usable ID is taken', K, "    if (made?.kind === 'created' && isGroupId(made.orderGroupId)) {", "    if (made?.kind === 'created') {", [KT]),
 ('make: two makes at once', K, "    if (stopped || making || id !== undefined) return;", "    if (stopped || id !== undefined) return;", [KT]),
 ('retry: a make that failed is never tried again', K, "    makeTimer = later(() => go(make), wait);", "    void wait;", [KT]),
 ("retry: the wait doesn't double", K, "    makeDelay = Math.min(makeDelay * 2, MAKE_RETRY_MAX_MS);", "    makeDelay = Math.min(makeDelay, MAKE_RETRY_MAX_MS);", [KT]),
 ('retry: a make refused locally is retried on a timer', K, "    if (local) return;" + NL, "", [KT]),
 ('keys: a key change during a make is lost', K, "        keysChangedInMake = true;", "        void 0;", [KT]),
 ('keys: a key change does not make a group', K, "      makeDelay = MAKE_RETRY_FIRST_MS;" + NL + "      go(make);" + NL + "    },", "      makeDelay = MAKE_RETRY_FIRST_MS;" + NL + "    },", [KT]),
 # ---- the feed's deleted, and replacing
 ('feed: a deleted group is kept', K, "        replace('margin group: the feed says Kalshi deleted the group; another is made');", "        void 0;", [KT]),
 ("feed: another group's update acts on the current one", K, "      if (groupOf !== id) return;" + NL, "", [KT]),
 ('replace: the new group counts as saved', K, "    groupAccount = undefined;" + NL + "    saved = false;", "    groupAccount = undefined;", [KT]),
 # ---- the app's perps subaccount (decision 50's 122a)
 ('subaccount: the group is made in the primary', K, "made = await o.orders.createGroup(MARGIN_GROUP_LIMIT, { subaccount: account });", "made = await o.orders.createGroup(MARGIN_GROUP_LIMIT, {});", [KT]),
 ('subaccount: the held group is checked in the primary', K, "read = await o.orders.getGroup(target, { subaccount: account });", "read = await o.orders.getGroup(target, {});", [KT]),
 ('subaccount: a group is carried while the subaccount is gone or another', K, "groupId: () => (!stopped && saved && !triggered && id !== undefined && accountNow() === groupAccount ? id : undefined),", "groupId: () => (!stopped && saved && !triggered && id !== undefined ? id : undefined),", [KT]),
 ('subaccount: with none, the start goes on', K, "    if (account === undefined) {" + NL + "      waitingForAccount = true;", "    if (account === undefined && Math.random() > 2) {" + NL + "      waitingForAccount = true;", [KT]),
 ('subaccount: a start waiting for the subaccount never goes on', K, "        log(\"margin group: the app's perps subaccount is known\");" + NL + "        begin(heldWaiting);", "        log(\"margin group: the app's perps subaccount is known\");", [KT]),
 ('subaccount: a new subaccount keeps the old group', K, "        if (account !== undefined && account !== groupAccount) {", "        if (account !== undefined && account !== groupAccount && Math.random() > 2) {", [KT]),
 ('replace: the new group starts triggered', K, "    saved = false;" + NL + "    triggered = false;" + NL + "    checkWaits = false;", "    saved = false;" + NL + "    checkWaits = false;", [KT]),
 ('trip: a feed reset ends the trip', K, "      } else if (eventType === 'reset') {" + NL + "        if (!triggered) return;", "      } else if (eventType === 'reset') {" + NL + "        trip = false;" + NL + "        tripTimer = clear(tripTimer);" + NL + "        if (!triggered) return;", [KT]),
 ('trip: the group gone ends the trip', K, "    saved = false;" + NL + "    triggered = false;" + NL + "    checkWaits = false;", "    saved = false;" + NL + "    triggered = false;" + NL + "    trip = false;" + NL + "    tripTimer = clear(tripTimer);" + NL + "    checkWaits = false;", [KT]),
 # ---- stop
 ('stop: a make answered after stop reports', K, "    making = false;" + NL + "    if (stopped) return;", "    making = false;", [KT]),
 ('stop: a report that stopped or saved it still sets a timer', K, "    if (stopped || id === undefined || saved) return;" + NL + "    reportTimer = later(", "    reportTimer = later(", [KT]),
 ("held: a held group of another limit says nothing", K, "      if (typeof limit === 'number' && limit !== MARGIN_GROUP_LIMIT) {", "      if (false) {", [KT]),
 ('stop: the report timer is left', K, "      makeTimer = clear(makeTimer);" + NL + "      reportTimer = clear(reportTimer);" + NL + "      tripTimer", "      makeTimer = clear(makeTimer);" + NL + "      tripTimer", [KT]),
 # ---- the wait while main can't read its file (the owner's 96a)
 ('wait: heldUnknown is ignored', K, "      if (unknown !== undefined && unknown !== false) {", "      if (false) {", [KT]),
 ('wait: a heldUnknown that throws counts as known', K, "        unknown = true;", "        unknown = false;", [KT]),
 ('wait: a key change while it waits makes a group', K, "      if (stopped || !started || waitingForHeld) return;", "      if (stopped || !started) return;", [KT]),
 ("wait: main's word is never acted on", K, "      begin(heldId);", "      void heldId;", [KT]),
 ("wait: a word from main with no wait under way acts", K, "      if (stopped || !waitingForHeld) return;", "      if (stopped) return;", [KT]),

 # ==== the start-up
 # ---- the app's orders (decision 39, 78a)
 ('mine: an order in another group is cancelled', S, "        if (typeof groupOf !== 'string' || !groups.has(groupOf)) continue;", "        if (typeof groupOf !== 'string') continue;", [ST]),
 ('mine: an order with no group is cancelled', S, "        if (typeof groupOf !== 'string' || !groups.has(groupOf)) continue;", "        if (groupOf !== undefined && !groups.has(groupOf as string)) continue;", [ST]),
 ('mine: an empty ID counts as a group', S, "      for (const g of ids as unknown[]) if (typeof g === 'string' && g.length > 0) groups.add(g);", "      for (const g of ids as unknown[]) if (typeof g === 'string') groups.add(g);", [ST]),
 ('mine: only the first group counts (the held one, not the current)', S, "      for (const g of ids as unknown[]) if", "      for (const g of (ids as unknown[]).slice(0, 1)) if", [ST]),
 ('mine: with no group, a round reads all and is done', S, "    if (groups.size === 0) {", "    if (false) {", [ST]),
 ('mine: the groups are asked once, not each round', S, None, sub(("  const round = async (): Promise<RoundEnd> => {", "  let firstGroups: Set<string> | undefined;" + NL + "  const round = async (): Promise<RoundEnd> => {"), ("    const groups = groupsNow();", "    const groups = (firstGroups ??= groupsNow());")), [ST]),
 # ---- the reads
 ('read: only the first perps market is read', S, "    for (const ticker of PERPS_MARKETS) {", "    for (const ticker of PERPS_MARKETS.slice(0, 1)) {", [ST]),
 ('read: the read is not of resting orders', S, "{ ticker, status: 'resting', limit: PAGE_LIMIT,", "{ ticker, limit: PAGE_LIMIT,", [ST]),
 ('read: only the first page is read', S, "      if (read.cursor === '') return whole;", "      return whole;", [ST]),
 ('read: a failed read counts as whole', S, "        log('a read of the resting orders failed');" + NL + "        return false;", "        log('a read of the resting orders failed');" + NL + "        return whole;", [ST]),
 ('read: a page with a skipped order counts as whole', S, "        log('a page of the resting orders had an order it could not read');" + NL + "        whole = false;", "        log('a page of the resting orders had an order it could not read');", [ST]),
 ("read: an order of the app's with no ID counts as whole", S, "          log(\"an order of the app's had no order ID\");" + NL + "          whole = false;", "          log(\"an order of the app's had no order ID\");", [ST]),
 ('read: a repeated cursor is followed', S, "      if (cursors.has(read.cursor)) {", "      if (false) {", [ST]),
 ('read: more pages than a round reads counts as whole', S, "    log('the resting orders had more pages than a round reads');" + NL + "    return false;", "    log('the resting orders had more pages than a round reads');" + NL + "    return whole;", [ST]),
 ('read: a market not read whole leaves the round done', S, "      if (!read) whole = false;" + NL, "", [ST]),
 # ---- the cancels
 ("cancel: the app's orders are not cancelled", S, "        outcome = await o.orders.cancel(orderId, { priority, subaccount });", "        outcome = { kind: 'canceled' } as MarginCancelOutcome;", [ST]),
 ('cancel: the cancel goes at normal priority', S, "o.orders.cancel(orderId, { priority, subaccount })", "o.orders.cancel(orderId, { subaccount })", [ST]),
 ('subaccount: the cancel goes to the primary', S, "o.orders.cancel(orderId, { priority, subaccount })", "o.orders.cancel(orderId, { priority })", [ST]),
 ('subaccount: the read covers every subaccount', S, "limit: PAGE_LIMIT, ...(cursor === '' ? {} : { cursor }), subaccount });", "limit: PAGE_LIMIT, ...(cursor === '' ? {} : { cursor }) });", [ST]),
 ('subaccount: with none, a round reads every subaccount', S, "      log('no perps subaccount yet');" + NL + "      return o.noneIsDone === true ? 'done' : 'not-done';", "      log('no perps subaccount yet');", [ST]),
 ('cancel: an unconfirmed cancel counts as gone', S, "        log(\"a cancel of a resting order of the app's did not confirm\");" + NL + "        gone = false;", "        log(\"a cancel of a resting order of the app's did not confirm\");", [ST]),
 ("cancel: a cancel's not-found counts as gone (it proves nothing alone)", S, "        log(\"a cancel found no order of the app's; the next round's read decides\");" + NL + "        gone = false;", "        log(\"a cancel found no order of the app's; the next round's read decides\");", [ST]),
 # ---- rounds and done
 ('round: no round follows one not done', S, "      timer = setTimer(go, wait);", "      void wait;", [ST]),
 ("round: the gap doesn't double", S, "    gap = Math.min(gap * 2, ROUND_GAP_MAX_MS);", "    gap = Math.min(gap, ROUND_GAP_MAX_MS);", [ST]),
 ('done: done before a round ends', S, "    done: () => finished,", "    done: () => ran,", [ST]),
 ('done: a done round is never told', S, "    if (end === 'done') {" + NL + "      finished = true;", "    if (end === 'done') {", [ST]),
 # ---- stop
 ('stop: the cancels go on after stop', S, "      if (stopped) return 'stopped';" + NL + "      const kind", "      const kind", [ST]),
 ('stop: a stop between reads lets the next read go', S, "    for (let page = 0; page < MAX_PAGES; page++) {" + NL + "      if (stopped) return 'stopped';" + NL, "    for (let page = 0; page < MAX_PAGES; page++) {" + NL, [ST]),
 ('stop: a stop before the cancels lets a cancel go', S, "    for (const orderId of mine) {" + NL + "      if (stopped) return 'stopped';" + NL, "    for (const orderId of mine) {" + NL, [ST]),
 ('stop: a read answered after stop goes on', S, "      if (stopped) return 'stopped';" + NL + "      if (typeof read !== 'object'", "      if (typeof read !== 'object'", [ST]),
 ("stop: the next round's timer is left", S, "      hasTimer = false;" + NL + "      try {" + NL + "        clearTimer(timer);", "      hasTimer = false;" + NL + "      try {" + NL + "        void timer;", [ST]),
 # ---- decision 52's 142a: a trip outside a press runs one; a press's end ends the trip and the hold
 ('trip: a trigger outside a press tells main nothing', K, "    log('margin group: the group tripped outside a press; main is told, and runs one');" + NL + "    tellTripped();", "    log('margin group: the group tripped outside a press; main is told, and runs one');", [KT]),
 ('trip: a trigger during a press is a trip', K, "    if (trip || stoppingNow()) return;", "    if (trip) return;", [KT]),
 ('trip: the trip is told once', K, "    tripTimer = later(tellTripped, REPORT_AGAIN_MS);" + NL + "  };", "  };", [KT]),
 ('trip: a press start keeps the tells armed', K, "      if (on) {" + NL + "        tripTimer = clear(tripTimer);", "      if (on) {" + NL + "        void 0;", [KT]),
 ("trip: a press's end leaves the hold", K, "      if (triggered) {" + NL + "        triggered = false;" + NL + "        log('margin group: the end of a press reset the group; entries may carry it');", "      if (triggered) {" + NL + "        log('margin group: the end of a press reset the group; entries may carry it');", [KT]),
 ("trip: a press's end leaves the trip", K, "      if (trip) {" + NL + "        trip = false;" + NL + "        tripTimer = clear(tripTimer);" + NL + "        log('margin group: the end of a press ends the trip');", "      if (trip) {" + NL + "        tripTimer = clear(tripTimer);" + NL + "        log('margin group: the end of a press ends the trip');", [KT]),
 ('trip: stop leaves the listener', K, "      try {" + NL + "        unlisten();", "      try {" + NL + "        void 0;", [KT]),
 # ---- decision 52's 143a: the start-up's rounds at a press
 ('press: the label is ignored', S, "  const label = o.label ?? 'perps start-up';", "  const label = 'perps start-up';", [ST]),
 ('press: the priority is ignored', S, "  const priority = o.priority ?? 'cancel';", "  const priority = 'cancel';", [ST]),
 ('press: no subaccount is never done', S, "      log('no perps subaccount yet');" + NL + "      return o.noneIsDone === true ? 'done' : 'not-done';", "      log('no perps subaccount yet');" + NL + "      return 'not-done';", [ST]),
 ('press: no group is never done', S, "      log('no margin group yet');" + NL + "      return o.noneIsDone === true ? 'done' : 'not-done';", "      log('no margin group yet');" + NL + "      return 'not-done';", [ST]),
 ('press: the start is done with no group', S, "      log('no margin group yet');" + NL + "      return o.noneIsDone === true ? 'done' : 'not-done';", "      log('no margin group yet');" + NL + "      return 'done';", [ST]),
 ('press: onDone is never told', S, "        try {" + NL + "          o.onDone();", "        try {" + NL + "          void 0;", [ST]),
 # ---- decision 51's 140a: the start's check for bare positions
 ('bare: a pending stop counts as one', B, "t.status === 'active' && (t.kind === 'trailing'", "(t.status === 'active' || t.status === 'pending_on_entry') && (t.kind === 'trailing'", [BT]),
 ('bare: a take-profit alone counts as a stop', B, "t.status === 'active' && (t.kind === 'trailing' || t.stopLossPrice !== undefined)", "t.status === 'active'", [BT]),
 ('bare: a trailing stop counts as none', B, "(t.kind === 'trailing' || t.stopLossPrice !== undefined)", "(t.stopLossPrice !== undefined)", [BT]),
 ('bare: an unread trigger is taken as none', B, "    if (read.skipped > 0) {", "    if (false) {", [BT]),
 ('bare: a failed read counts as whole', B, "      log(\"a position's stops could not be read; the next round reads them again\");" + NL + "      whole = false;", "      log(\"a position's stops could not be read; the next round reads them again\");", [BT]),
 ('bare: a flat position is read', B, " && Number.isSafeInteger(p.position) && p.position !== 0,", " && Number.isSafeInteger(p.position),", [BT]),
 ("bare: another subaccount's position is read", B, "    (p) => p.subaccount === subaccount && PERPS_MARKETS.includes(p.ticker)", "    (p) => PERPS_MARKETS.includes(p.ticker)", [BT]),
 ('bare: another market is read', B, "p.subaccount === subaccount && PERPS_MARKETS.includes(p.ticker) && ", "p.subaccount === subaccount && ", [BT]),
 ('bare: no subaccount counts as done', B, "  if (!isSubaccount(subaccount)) return false;", "  if (!isSubaccount(subaccount)) return true;", [BT]),
 ('bare: a positions read that fails counts as done', B, "    log(\"the positions could not be read for their stops; the next round reads them again\");" + NL + "    return false;", "    log(\"the positions could not be read for their stops; the next round reads them again\");" + NL + "    return true;", [BT]),
 ('bare: a close that throws counts as done', B, "      log('the close at once could not be asked for; the next round asks again');" + NL + "      whole = false;", "      log('the close at once could not be asked for; the next round asks again');", [BT]),
 ('bare: a bare position is not closed', B, "    try {" + NL + "      o.closeAtOnce(ticker);", "    try {" + NL + "      void ticker;", [BT]),
 # ---- decision 52's 150a: a refusal for the group's limit
 ("refusal: the limit's refusal changes nothing", K, "      if (stopped || id === undefined || code !== 'exceeded_order_group_contracts_limit') return;", "      if (true) return;", [KT]),
 ('refusal: any refusal trips', K, "      if (stopped || id === undefined || code !== 'exceeded_order_group_contracts_limit') return;", "      if (stopped || id === undefined) return;", [KT]),
 ('current: a triggered group is not the current one', K, "    currentGroup: () => (stopped ? undefined : id),", "    currentGroup: () => (stopped || triggered ? undefined : id),", [KT]),
 ('bare: the label is ignored', B, "  const label = o.label ?? 'perps start-up';", "  const label = 'perps start-up';", [BT, 'packages/core/src/perps/side.test.ts']),
 ('rounds: a false round is done', B, "      if (whole) {" + NL + "        finished = true;", "      if (true) {" + NL + "        finished = true;", [BT]),
 ('rounds: the gap never doubles', B, "      gap = Math.min(gap * 2, ROUND_GAP_MAX_MS);" + NL, "", [BT]),
 ('rounds: the gap has no most', B, "      gap = Math.min(gap * 2, ROUND_GAP_MAX_MS);", "      gap = gap * 2;", [BT]),
 ('rounds: stop leaves the armed round', B, "      hasTimer = false;" + NL + "      try {" + NL + "        clearTimer(timer);", "      hasTimer = false;" + NL + "      try {" + NL + "        void timer;", [BT]),
 ('rounds: a round answered after stop goes on', B, "    })().then((whole) => {" + NL + "      if (stopped) return;", "    })().then((whole) => {", [BT]),
]

GROUPS = {
    'rounds': "the check's rounds: again after a false round, 1 s doubling to 30 s, until one is whole, or stop (decision 52's 153a)",
    'press': "a press's sweep runs the start-up's rounds with its own label, the kill priority, done at once with nothing to look for, telling once (decision 52's 143a)",
    'bare': "at the start an open perps position in the app's subaccount with no active or pending stop is closed at once; a read that proves nothing is not done (decision 51's 140a)",
    'refusal': "an entry refused for the group's limit is the group triggered: held back, and a trip outside a press (decision 52's 150a)",
    'current': "the keeper's current group, triggered or not, for a press's sweep (decision 52's 143a)",
    'trip': "the margin group triggered outside a press is a trip told to main, again every 30 s until a press; only a press's end ends it, and it ends the hold (decision 52's 142a)",
    'subaccount': "the group is made, checked and carried in the app's perps subaccount, and the start-up reads and cancels there; with none, nothing is done (decision 50's 122a)",
    'wait': "while main can't read its file, nothing is made or checked until it says what it holds (96a)",
    'limit': "the group's limit, 100 contracts per 15 s (decision 40)",
    'carry': "a group is carried only once main has saved it, not while triggered, and not after stop (83a)",
    'saved': "only main's save of the current group counts",
    'held': 'a held group is used at once, and checked',
    'check': 'the check replaces the held group only on Kalshi\'s "not found", and a refused check runs again when the keys change',
    'make': 'a group made is reported until saved, with the one it replaces; one make at a time',
    'retry': 'a make that failed is tried again, the wait doubling; one refused locally waits for the keys',
    'keys': 'a key change makes the group, even one that comes during a make',
    'feed': "the feed's deleted replaces the current group; another group's update changes nothing",
    'replace': 'a replacing group starts unsaved and not triggered',
    'stop': 'nothing after stop',
    'mine': "only orders carrying one of the app's groups are cancelled (decision 39, 78a)",
    'read': 'both markets, every page, and a read that is not whole leaves the round not done',
    'cancel': "the app's orders are cancelled, and count as gone only when confirmed or found gone",
    'round': 'another round follows one not done',
    'done': '`done()` turns true only when a round is done',
}

if __name__ == '__main__':
    main(M, groups=GROUPS)
