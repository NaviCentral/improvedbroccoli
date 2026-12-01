"""Mutation checks for main's handling of the core's order group reports, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers apps/desktop/src/order-group-reports.ts and the parts of apps/desktop/src/main.ts that wire it (test: order-group-reports.test.ts, which pins main.ts by
reading it as text). The rules are docs/stopping.md, "The kill switch" (KaDesk's decisions 30 point 2 and 32 point 2, with decision 43: the groups are
saved in main's order groups file, order-groups-file.ts, through the order groups holder, order-groups-holder.ts, and a trip runs a press of the kill switch).
What the entries aim at:
- the ID: GROUP_ID is the form of the core's order client, an ID that is not a string of that form is refused with one fixed line (nothing saved, sent or removed);
- the save: `order-group-saved` is sent only after the holder's `addGroup` resolved true, with the right type and ID; a false, rejected or throwing add sends nothing and
  removes nothing, with one fixed line;
- `replaces`: it must be a list (anything else is ignored with one line, and the add still goes); each entry of the form and different from the ID is removed,
  each once, in order, only after the save and the answer; a bad entry is skipped (one line per message); one removal that is false, rejects or throws
  does not stop the next, and a throwing send does not stop the removals;
- no holder: a holder that is undefined, or whose getter throws, is looked up at each message, logs one line and sends nothing;
- a trip runs a press of the kill switch (`press('trip')`, or `press('trip', 'while-closed')` for exactly that `why`) once per report, at every report, and touches
  no group;
- the throws are guarded: a throwing logger, send or press, and a malformed message, never make `onCoreMessage` throw;
- no log line holds a group ID or an error's text;
- main.ts: init's `groups: groupsHolder?.savedGroups() ?? []` (only the saved groups: a core is never handed a group the file may not hold), the module built
  once right after the kill switch with the holder looked up at each message, the
  send, the trip press and main's log lines, and the two routed cases of `handleCoreMessage` with the dropped-and-logged else.

Not entries, on purpose (no test could see a difference, or the change cannot be made on its own):
- `holder = undefined;` in the catch around `o.holder()`: `holder` is declared without a value, so it is undefined already;
- `removed !== true` as `!removed`: `removeGroup` resolves a boolean, so the two agree;
- Promise.all instead of the sequential loop over the removals: the same calls in the same order, and the answer is sent before either;
- the `as unknown[]` cast, the type annotations and the imports: types only, nothing runs differently;
- `let orderGroupReports: OrderGroupReports | undefined;` written with `= undefined`: the same value (the test's pin of the declaration would fail, but only on the text);
- the comments (the test strips them before it reads main.ts).

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
Entries that change only GROUP_ID's pattern, or main.ts's wiring, are caught by the test's text pins, not by behavior.
Cut to the money path by Kenning's decision 22: 5 entries, one per rule that guards money; decision 43 added 'wiring: init hands a core every group held,
saved or not' (the latch holder's script named that rule but had no entry for it): 6 entries.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
R = 'apps/desktop/src/order-group-reports.ts'
MAIN = 'apps/desktop/src/main.ts'
T = 'apps/desktop/src/order-group-reports.test.ts'

GROUPS = {
    'margin': 'a margin group is answered only once saved (83a)',
    'save': 'order-group-saved is sent only after the add resolved true; a false, rejected or throwing add sends nothing and removes nothing',
    'trip': "a trip runs a press of the kill switch at every report and touches no group",
    'wiring': "main.ts: init's groups, the module built once after the kill switch, and the two routed cases (`order-group-tripped` is kept because it is the only route by which a trip reaches the keeper)",
}

M = [
 ('save: a truthy answer that is not true counts as saved', R, "saved = (await holder.addGroup(id, exchangeIndex)) === true;", "saved = !!(await holder.addGroup(id, exchangeIndex));", [T]),
 ('save: the answer is sent even when the add was not saved', R, None,
  sub(("    let saved: boolean;" + NL + "    try {" + NL + "      saved = (await holder.addGroup(", "    let saved: boolean;" + NL + "    queueMicrotask(() => o.send({ type: 'order-group-saved', id }));" + NL + "    try {" + NL + "      saved = (await holder.addGroup(")), [T]),
 ('trip: a trip is not handled', R, "          onTrip(msg.why);", "          void 0;", [T]),
 ('trip: the press is not made', R, "      if (whileClosed) o.press('trip', 'while-closed');\n      else o.press('trip');", "      void 0;", [T]),
 ('wiring: init hands a core every group held, saved or not', MAIN, "groups: groupsHolder?.savedGroups() ?? [],", "groups: groupsHolder?.groups() ?? [],", [T]),
 ('wiring: order-group-tripped is not routed', MAIN, "      case 'order-group':" + NL + "      case 'order-group-tripped':", "      case 'order-group':", [T]),
 # ---- the margin group (decision 40, the owner's 83a): saved before it is answered
 ('margin: a report naming the saved group it replaces is logged as losing it', R, "    if (isGroupId(heldSaved) && heldSaved !== id && replaces !== heldSaved) {", "    if (isGroupId(heldSaved) && heldSaved !== id) {", [T]),
 ('margin: a report replacing a saved group it does not name says nothing', R, "    if (isGroupId(heldSaved) && heldSaved !== id && replaces !== heldSaved) {", "    if (false) {", [T]),
 ('margin: a margin group not saved is answered', R, "    if (!saved) {" + NL + "      log('a margin group is not saved (refused, failed or replaced); the core repeats its report');" + NL + "      return;" + NL + "    }" + NL, "", [T]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
