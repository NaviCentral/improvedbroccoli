"""Mutation checks for the core's order groups per exchange index, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers packages/core/src/order-group/group-keepers.ts (test: group-keepers.test.ts), the manager that builds one `createGroupKeeper` slot per exchange index
(Kenning's decisions 6, 18 and 39; docs/stopping.md, "The order group, Kalshi's backstop"). Each slot's own rules are in mutate-group-keeper.py. What the entries aim at:
- the pick: `orderGroupId(index)` is the group of that index's slot, and of no other;
- `isTripped()`: true when any slot is tripped, and when a slot throws (fail closed);
- the fan-out (`each`: saved, an update, an order's refusal, a key change, a caps change, stop): it reaches every slot even when one throws;
- the held groups split by index: an ID that the present map doesn't name goes to no slot (it stays in main's list, still triggered, reset and swept), and only an absent
  map puts every held ID on index 0.

Not entries, on purpose (no test could see a difference, or the same test catches it through another entry):
- the wording of the log lines and the guards on the `indexes` list (an invalid or repeated index gets no slot): the default list is fixed and a bad index only gives a slot nobody asks for;
- `orderGroupId`'s `catch { return undefined; }` and `orderGroupIds`'s own catch (it logs once per slot): a throwing slot gives no group either way a test can see, and the gateway refuses an index with none;
- the split's `Object.hasOwn(map, g)` against the prototype: a name on the prototype is no valid index, so the slot lookup refuses it.

Kenning's decision 39 (Kenning's decision 22's cap): 5 entries, one per rule that guards money.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
R = 'packages/core/src/order-group/group-keepers.ts'
T = 'packages/core/src/order-group/group-keepers.test.ts'

GROUPS = {
    'pick': 'a market of an index carries the group of that index\'s slot, and of no other',
    'tripped': 'isTripped is true when any slot is tripped, and when a slot throws',
    'fanout': 'a call reaches every slot, even when one throws',
    'held': 'a held group goes to the slot of its index in main\'s map; one the present map doesn\'t name goes to no slot; every one is index 0 only when the map is absent',
}

M = [
 ('pick: every index gets the group of index 0', R, "    orderGroupId(exchangeIndex) {\n      const k = slots.get(exchangeIndex);", "    orderGroupId(exchangeIndex) {\n      const k = slots.get(0);", [T]),
 ('tripped: a tripped slot is not noticed', R, "if (k.isTripped()) return true;", "if (false) return true;", [T]),
 ('tripped: a slot that throws is not tripped', R, "        } catch {\n          return true;\n        }", "        } catch {\n          // (mutant)\n        }", [T]),
 ('fanout: a slot that throws stops the others', R, "      } catch {\n        log(`order groups: a group keeper threw (index ${index})`);\n      }\n    }\n  };", "      } catch {\n        return;\n      }\n    }\n  };", [T]),
 ('held: a group the map does not name goes to index 0', R, "const at = typeof g === 'string' && Object.hasOwn(map, g) ? map[g] : undefined;", "const at = typeof g === 'string' && Object.hasOwn(map, g) ? map[g] : 0;", [T]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
