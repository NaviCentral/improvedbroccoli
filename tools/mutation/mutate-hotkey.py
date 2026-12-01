"""Mutation checks for the kill switch's global hotkey, a guarded path: each entry changes one thing, and the named tests must then fail.

Covers apps/desktop/src/hotkey.ts (test: hotkey.test.ts). The rules are docs/stopping.md, "The kill switch", "What sets it off". What the entries aim at:
- the key is Ctrl+Alt+Shift+J (Electron's accelerator and the label shown to the owner), registered at once;
- a refusal (false), a throw and an `isRegistered` that says false after a true answer all count as unavailable;
- while unavailable it tries again every 60 s with the injected timers, and a success becomes registered and tells the listeners;
- the status is logged with fixed phrases, once at the start and at each change, never at every retry;
- the press calls `onPress` (main runs a press of the kill switch; decision 43) and a throw from it is caught and logged as a fixed phrase;
- a held key's repeats are joined into one press (a key event less than `PRESS_JOIN_MS`, 1 s, after the last key event, dropped or not, is dropped: a second press
  would only start the press under way over again); the first press always goes through, and a clock that throws or steps back never drops one;
- a key already held from an earlier try is asked about (`isRegistered`) before it is registered again;
- `dispose()` stops the retries, unregisters the key it holds, is safe to call twice and never throws;
- a logger, a listener or a timer that throws harms nothing.

Cut to the money path by Kenning's decision 22: 2 entries, one per rule that guards money.

An entry with a `# survivor?` comment above it is one the existing tests are not expected to catch (a gap to close with a test), not a mistake in the entry.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
H = 'apps/desktop/src/hotkey.ts'
T = 'apps/desktop/src/hotkey.test.ts'

GROUPS = {
    'register': 'it registers at once, and a refusal, a throw or a failed second check is unavailable',
    'press': 'the callback calls onPress, a held key\'s repeats are joined, and a throw from onPress is caught and logged as a fixed phrase',
}

M = [
 # ---- registering
 ('register: a refusal counts as registered', H, "      if (!o.register(KILL_SWITCH_ACCELERATOR, onKey)) return 'unavailable';", "      if (o.register(KILL_SWITCH_ACCELERATOR, onKey)) return 'unavailable';", [T]),
 # ---- the press
 ('press: the callback does not press', H, "      o.onPress();", "      undefined;", [T]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
