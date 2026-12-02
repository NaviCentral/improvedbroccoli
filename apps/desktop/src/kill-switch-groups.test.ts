import { describe, expect, it } from 'vitest';
import { groupsToCall } from './kill-switch-groups';

describe("the groups a press and the start reset call (decision 52's 142a)", () => {
  const EVENT = ['og-index-0', 'og-index-2'];
  const MARGIN = 'mg-perps';

  it('the event groups, then the margin group while main knows the perps subaccount', () => {
    expect(groupsToCall(EVENT, MARGIN, 7)).toEqual([...EVENT, MARGIN]);
  });

  it('the margin group too while the key service is not built yet (its calls retry until it is)', () => {
    expect(groupsToCall(EVENT, MARGIN, 'unknown')).toEqual([...EVENT, MARGIN]);
  });

  it('no margin group with no perps subaccount recorded: nothing of the app\'s carries it, and a call naming none would hold the press', () => {
    expect(groupsToCall(EVENT, MARGIN, null)).toEqual(EVENT);
  });

  it('no margin group held: the event groups alone; none at all: none', () => {
    expect(groupsToCall(EVENT, undefined, 7)).toEqual(EVENT);
    expect(groupsToCall([], undefined, 7)).toEqual([]);
    expect(groupsToCall([], MARGIN, 7)).toEqual([MARGIN]);
  });

  it('a margin ID also listed as an event group is listed once, and the list given is not changed', () => {
    const event = [...EVENT, MARGIN];
    expect(groupsToCall(event, MARGIN, 7)).toEqual(event);
    const kept = [...EVENT];
    groupsToCall(kept, MARGIN, 7);
    expect(kept).toEqual(EVENT);
  });
});
