/**
 * The order groups main's kill switch calls at a press, and the start reset at each start (decision 52's 142a; decision 43's 63a and 64a).
 * Money-path code, guarded.
 *
 * The event groups main holds, and the app's margin group (decision 40, 83a) beside them, last, while main can call it: the group lives
 * in the app's perps subaccount (decision 50's 122a), so it is called only while main knows that subaccount (the last one read in the
 * run), or while the key service isn't built or hasn't finished its first read (`'unknown'`: its calls then retry until it has, as an
 * event group's do). With no subaccount recorded the core gets none and refuses
 * every perps entry, so no order of the app's carries the group; a call that can't name the subaccount would only retry, and hold the
 * press for good. A margin ID that is also listed as an event group is listed once.
 */
export function groupsToCall(eventGroups: readonly string[], marginGroup: string | undefined, perpsSubaccount: 'unknown' | number | null): string[] {
  const groups = [...eventGroups];
  if (marginGroup === undefined || perpsSubaccount === null || groups.includes(marginGroup)) return groups;
  return [...groups, marginGroup];
}
