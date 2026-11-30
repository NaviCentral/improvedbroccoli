import { describe, expect, it } from 'vitest';
import type { RecordsCheck } from '@improvedbroccoli/protocol';
import { checkCreditsLine, fileLine, lotLine, subtraderLine } from './check-model';

const base = { year: 2026, rows: 1200, otherYears: 0, through: '2026-10-31', afterFile: 0 } as RecordsCheck;
const id = '3f2a9c10-1111-4222-8333-444455556666';

describe('the check against Kalshi file, in words', () => {
  it('the file line: rows, what is not compared, and no rows', () => {
    expect(fileLine('k.csv', base)).toBe('k.csv: 1,200 rows for 2026, through 2026-10-31.');
    expect(fileLine('k.csv', { ...base, rows: 1, otherYears: 1, afterFile: 1 })).toBe("k.csv: 1 row for 2026, through 2026-10-31. 1 row of other years isn't compared. 1 of improvedbroccoli's lots closed after 2026-10-31 isn't compared.");
    expect(fileLine('k.csv', { ...base, otherYears: 3, afterFile: 2 })).toContain("3 rows of other years aren't compared. 2 of improvedbroccoli's lots closed after 2026-10-31 aren't compared.");
    expect(fileLine('k.csv', { ...base, rows: 0, through: null })).toBe('k.csv: no rows for 2026.');
  });
  it('the credits line: to the file end, and credits that could not be read', () => {
    const c = { ...base, credits: '5.00', kalshiWithCredits: '10.00', creditsUnreadable: 0 } as RecordsCheck;
    expect(checkCreditsLine(c)).toBe("With 2026's credits to 2026-10-31 ($5.00), Kalshi's Tax Info page should show $10.00 with fees.");
    expect(checkCreditsLine({ ...c, creditsUnreadable: 1 })).toContain("with fees. 1 credit record couldn't be read, so this may be short.");
    expect(checkCreditsLine({ ...c, creditsUnreadable: 3 })).toContain("with fees. 3 credit records couldn't be read, so this may be short.");
  });
  it('a subtrader line: none, one, two and three subaccounts', () => {
    expect(subtraderLine({ id, rows: 1, subaccounts: [] })).toBe("Kalshi's subtrader 3f2a9c10…6666: 1 row, matched to no lot.");
    expect(subtraderLine({ id: 'abc', rows: 4, subaccounts: [0] })).toBe("Kalshi's subtrader abc: 4 rows, matched to subaccount 0.");
    expect(subtraderLine({ id, rows: 4, subaccounts: [0, 2] })).toContain('matched to subaccounts 0 and 2.');
    expect(subtraderLine({ id, rows: 4, subaccounts: [0, 1, 2] })).toContain('matched to subaccounts 0, 1 and 2.');
  });
  it('a lot line, with and without what differs', () => {
    const lot = { status: 'different', market: 'KXA-1', side: 'no', count: '2.5', opened: '2026-03-10 10:00:00', closed: '2026-03-10 11:00:05', what: 'closed: a, b' } as const;
    expect(lotLine(lot)).toBe('Different · KXA-1 NO 2.5 · opened 2026-03-10 10:00:00 · closed 2026-03-10 11:00:05: closed: a, b');
    expect(lotLine({ ...lot, status: 'only-kalshi', what: '' })).toBe("Only Kalshi's · KXA-1 NO 2.5 · opened 2026-03-10 10:00:00 · closed 2026-03-10 11:00:05");
  });
});
