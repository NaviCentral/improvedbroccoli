"""Mutation checks for the production-orders switch, a guarded path (the order gateway's environment test, KaDesk's decision 21; the owner's setting is the switch, Kenning's decision 38): each entry changes one thing in packages/core/src/gateway/production.ts, and a named test must then fail.

The test is production.test.ts, beside it. What matters most, and what the entries aim at:
- nothing but 'production' with the owner's setting exactly true is allowed (a run-time 'demo' is refused);
- production needs the owner's setting to be exactly true;
- an unknown environment is a no, never a yes.

The script also covers the owner's setting's holder (apps/desktop/src/production-orders-holder.ts): it is off until its load, only a production run may turn it on,
and the load reads the saved setting back (fluffyfiesta's decision 15, cut 6): it starts on only from a clean read (no notice) of exactly `on: true`, in a production run,
when no turn-off came before or during the load. (The load's refusal once a quit has begun has no entry, to hold the cap: main starts no core then.)

8 entries. Cut to the money path by Kenning's decision 22 (5 entries then, one per rule that guards money); Kenning's decision 55 cut one (to hold the 300-entry cap): 'env: production is allowed whatever the setting', the removal of the setting's test, kept by 'setting: the owner setting is read as truthy' on the same line (a test that catches the weakened form fails on the removal too); fluffyfiesta's decision 15's cut 6 added the 4 'start' entries.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
PN = 'packages/core/src/gateway/production.ts'
PT = 'packages/core/src/gateway/production.test.ts'
HS = 'apps/desktop/src/production-orders-holder.ts'
H = 'apps/desktop/src/production-orders-holder.test.ts'

GROUPS = {
    'env': "which environments are allowed: production only, on the owner's setting, nothing else",
    'setting': "production needs the owner's setting, exactly true",
    'holder': 'the holder: off until its load, the environment',
    'start': 'the start: a saved on is read back only from a clean read of exactly true, in a production run, with no turn-off asked',
}

M = [
 # ---- the environment
 ('env: an unknown environment is allowed', PN, "if (env !== 'production') return false;", "if (env !== 'production') return true;", [PT]),
 # ---- the owner's setting
 ('setting: the owner setting is read as truthy', PN, "(ownerSettingOn as unknown) === true", "Boolean(ownerSettingOn)", [PT]),
 # ---- the owner's setting's holder: the start and the environment
 ('holder: starts on', HS, "  let on = false;", "  let on = true;", [H]),
 ('holder: a run that is not production is allowed', HS, "    if (!isProduction()) return 'not a production run';" + NL, "", [H]),
 # ---- the start: the saved setting read back (fluffyfiesta's decision 15, cut 6)
 ('start: a saved on is read as truthy', HS, "if (r?.notice !== undefined || r?.on !== true) {", "if (r?.notice !== undefined || !r?.on) {", [H]),
 ('start: a read with a notice may start on', HS, "if (r?.notice !== undefined || r?.on !== true) {", "if (r?.on !== true) {", [H]),
 ('start: a turn-off asked during the load is overridden by a saved on', HS, "          if (offSeq !== 0) {", "          if (false) {", [H]),
 ('start: a saved on starts on in a run that is not production', HS, "          if (!isProduction()) {" + NL + "            log('[main] production orders: a saved on is not kept: not a production run; starting off');" + NL + "            return;" + NL + "          }" + NL, "", [H]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
