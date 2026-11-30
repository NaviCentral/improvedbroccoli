/**
 * The cross-check's shape comparison (KaDesk's decision 62 point 4; test support, not shipped): the real core's replies and the fake core's
 * (packages/fake-core) for the same case must have the same shape. A shape is what a value is made of, not its numbers or words: the
 * same keys, each holding the same kind of value (null, boolean, number, string, array or object), all the way down. The fields that
 * say which variant a value is (`DISCRIMINANTS`) are compared by value too, so a `placed` can't match a `refused`. An empty array
 * matches any array, since one case may list nothing where the other lists something; two non-empty arrays compare their first items.
 */

/** The fields compared by value: the variant a message or result is (`type`, `kind`, `how`), and an order's terms (`side`, `action`, `state`). */
export const DISCRIMINANTS: ReadonlySet<string> = new Set(['type', 'kind', 'how', 'side', 'action', 'state']);

function kindOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

/**
 * Where `a` and `b` first differ in shape, as a path (`$.state.orders[0].price: number vs string`), or undefined when they match.
 * Keys are compared as sets, sorted, so the order they were written in doesn't count.
 */
export function shapeDifference(a: unknown, b: unknown, path = '$'): string | undefined {
  // Nothing on either side is no match: a pair whose message never came must fail, not compare equal.
  if (path === '$' && (a === undefined || b === undefined)) return `$: ${a === undefined ? 'nothing from the first' : ''}${a === undefined && b === undefined ? ', ' : ''}${b === undefined ? 'nothing from the second' : ''}`;
  const ka = kindOf(a);
  const kb = kindOf(b);
  if (ka !== kb) return `${path}: ${ka} vs ${kb}`;
  if (ka === 'array') {
    const aa = a as unknown[];
    const bb = b as unknown[];
    if (aa.length === 0 || bb.length === 0) return undefined;
    return shapeDifference(aa[0], bb[0], `${path}[0]`);
  }
  if (ka !== 'object') return undefined;
  const oa = a as Record<string, unknown>;
  const ob = b as Record<string, unknown>;
  const keysA = Object.keys(oa).filter((k) => oa[k] !== undefined).sort();
  const keysB = Object.keys(ob).filter((k) => ob[k] !== undefined).sort();
  const onlyA = keysA.filter((k) => !keysB.includes(k));
  const onlyB = keysB.filter((k) => !keysA.includes(k));
  if (onlyA.length > 0 || onlyB.length > 0) {
    return `${path}: keys ${onlyA.length > 0 ? `only in the first: ${onlyA.join(', ')}` : ''}${onlyA.length > 0 && onlyB.length > 0 ? '; ' : ''}${onlyB.length > 0 ? `only in the second: ${onlyB.join(', ')}` : ''}`;
  }
  for (const k of keysA) {
    const va = oa[k];
    const vb = ob[k];
    if (DISCRIMINANTS.has(k) && typeof va === 'string' && typeof vb === 'string' && va !== vb) return `${path}.${k}: '${va}' vs '${vb}'`;
    const d = shapeDifference(va, vb, `${path}.${k}`);
    if (d !== undefined) return d;
  }
  return undefined;
}
