import { describe, expect, it, vi } from 'vitest';
import { LiveHub, type EventChange, type LiveMarketInfo } from './hub';
import type { Strikes } from './messages';
import { NOW, harness, lifecycle, strikes, useFakeClock } from './hub-test-support';

useFakeClock();

describe('unreadable marks', () => {
  const marks = (hub: LiveHub) => [...(hub.marketInfo('M1')?.unreadable ?? [])].sort();
  /** A `metadata_updated` for M1 with these strikes read, the others left out, and these fields it could not read. */
  const meta = (over: Partial<Strikes> & { unreadable?: string[] } = {}) => {
    const { unreadable = [], ...k } = over;
    return lifecycle('metadata_updated', { strikes: { strikeType: null, floorStrike: null, capStrike: null, customStrike: null, ...k }, unreadable });
  };

  it('says what a message could not read, with the market and with the change it makes', () => {
    const { hub, subscribe } = harness();
    subscribe();
    const got: EventChange[] = [];
    const seen: LiveMarketInfo[] = [];
    hub.onEventChange('E1', (c) => got.push(c));
    hub.onMarketChange('M1', (i) => seen.push(i));
    hub.onData(lifecycle('created', { ticker: 'M1', eventTicker: 'E1', strikes: { ...strikes, capStrike: null }, unreadable: ['cap_strike'] }));
    expect(got).toMatchObject([{ kind: 'market-created', unreadable: ['cap_strike'] }]);
    expect(hub.marketInfo('M1')?.unreadable).toEqual(['cap_strike']);
    expect(seen.at(-1)?.unreadable).toEqual(['cap_strike']);
  });

  it('keeps a mark through messages that say nothing of its field, so an old strike is never taken as current', () => {
    const { hub, subscribe } = harness();
    subscribe();
    hub.onData(meta({ capStrike: '5' }));
    hub.onData(meta({ unreadable: ['cap_strike'] }));
    expect(hub.marketInfo('M1')).toMatchObject({ strikes: { capStrike: '5' }, unreadable: ['cap_strike'] }); // the old cap, marked
    hub.onData(lifecycle('close_date_updated', { closeTs: 300 }));
    hub.onData(lifecycle('price_level_structure_updated', { priceLevelStructure: 'linear_cent', priceRanges: [{ start: 0, end: 10000, step: 100 }] }));
    hub.onData(meta({ floorStrike: '2' })); // the cap left out: unchanged, so still unknown
    hub.onData(lifecycle('activated'));
    expect(hub.marketInfo('M1')).toMatchObject({ closeTs: 300, strikes: { floorStrike: '2', capStrike: '5' }, unreadable: ['cap_strike'] });
  });

  it('clears a mark when a later message supplies its field readable', () => {
    const { hub, subscribe } = harness();
    subscribe();
    const seen: LiveMarketInfo[] = [];
    hub.onMarketChange('M1', (i) => seen.push(i));
    hub.onData(meta({ unreadable: ['floor_strike'] }));
    hub.onData(lifecycle('price_level_structure_updated', { priceLevelStructure: 'linear_cent', unreadable: ['price_ranges'] }));
    expect(marks(hub)).toEqual(['floor_strike', 'price_ranges']);
    hub.onData(meta({ floorStrike: '7' }));
    expect(hub.marketInfo('M1')).toMatchObject({ strikes: { floorStrike: '7' }, unreadable: ['price_ranges'] });
    hub.onData(lifecycle('price_level_structure_updated', { priceLevelStructure: 'linear_cent', priceRanges: [{ start: 0, end: 10000, step: 100 }] }));
    expect(hub.marketInfo('M1')?.unreadable).toEqual([]);
    expect(seen.at(-1)?.unreadable).toEqual([]);
  });

  it('takes a field as supplied only from a message that carries it, and only when it was read', () => {
    const { hub, subscribe } = harness();
    subscribe();
    hub.onData(lifecycle('created', { eventTicker: 'E1', unreadable: ['additional_metadata', 'price_ranges'] })); // no strikes read
    // `metadata_updated` carries no `additional_metadata`, and `created`'s bands are absent here: neither mark goes.
    hub.onData(meta({ strikeType: 'between', floorStrike: '1', capStrike: '2', customStrike: '{"a":1}' }));
    expect(marks(hub)).toEqual(['additional_metadata', 'price_ranges']);
    // A `custom_strike` cut short is held as text but named unreadable: it marks, and does not clear.
    hub.onData(meta({ customStrike: '{"a":"xx', unreadable: ['custom_strike'] }));
    expect(marks(hub)).toEqual(['additional_metadata', 'custom_strike', 'price_ranges']);
    // A `created` whose `additional_metadata` was read supplies it, and the strikes and bands it carries.
    hub.onData(lifecycle('created', { eventTicker: 'E1', strikes: { ...strikes, customStrike: '{"a":1}' }, priceRanges: [{ start: 0, end: 10000, step: 100 }] }));
    expect(marks(hub)).toEqual([]);
  });

  it('clears a mark on a fresh read that gave its field readable, but not one set after the read was asked for', () => {
    let clock = NOW;
    const { hub, subscribe } = harness({ now: () => clock });
    subscribe(1, { bars: false });
    const seen: LiveMarketInfo[] = [];
    hub.onMarketChange('M1', (i) => seen.push(i));
    hub.onData(meta({ unreadable: ['floor_strike', 'cap_strike'] }));
    clock += 10_000;
    const asked = clock; // the event view asks Kalshi for the event
    clock += 500;
    hub.onData(lifecycle('price_level_structure_updated', { unreadable: ['price_ranges'] })); // while the read is in flight
    clock += 500;
    seen.length = 0;
    hub.noteFreshRead('M1', ['floor_strike', 'price_ranges'], asked);
    expect(marks(hub)).toEqual(['cap_strike', 'price_ranges']); // the cap wasn't read; the bands' mark may postdate the reply
    expect(seen).toHaveLength(1);
    expect([...seen[0]!.unreadable].sort()).toEqual(['cap_strike', 'price_ranges']);
    hub.noteFreshRead('M1', ['floor_strike', 'price_ranges'], asked); // nothing left to clear: no news
    expect(seen).toHaveLength(1);
    clock += 10_000;
    hub.noteFreshRead('M1', ['cap_strike', 'price_ranges'], clock);
    expect(marks(hub)).toEqual([]);
    expect(seen).toHaveLength(2);
    hub.noteFreshRead('UNSHOWN', ['cap_strike'], clock); // a market the hub holds nothing for
    expect(hub.marketInfo('UNSHOWN')).toBeUndefined();
  });

  it('takes the read\'s request time as it is, and keeps a mark set within 5 seconds before it, since Kalshi may have cached the reply', () => {
    const { hub, subscribe } = harness({ now: () => NOW });
    subscribe(1, { bars: false });
    hub.onData(meta({ unreadable: ['floor_strike'] })); // set at NOW
    hub.noteFreshRead('M1', ['floor_strike'], NOW + 4_999);
    expect(marks(hub)).toEqual(['floor_strike']);
    hub.noteFreshRead('M1', ['floor_strike'], NOW + 5_000); // a cutoff equal to the mark's time: the read may not reflect it
    expect(marks(hub)).toEqual(['floor_strike']);
    hub.noteFreshRead('M1', ['floor_strike'], NOW + 5_001);
    expect(marks(hub)).toEqual([]);
  });

  it('keeps a mark named again after a read was asked for, past that read and one asked for within the cache margin of it', () => {
    let clock = NOW;
    const { hub, subscribe } = harness({ now: () => clock });
    subscribe(1, { bars: false });
    const unreadableFloor = () => meta({ unreadable: ['floor_strike'] });
    hub.onData(unreadableFloor());
    clock += 10_000;
    const asked = clock;
    clock += 1_000;
    hub.onData(unreadableFloor());
    hub.noteFreshRead('M1', ['floor_strike'], asked);
    expect(marks(hub)).toEqual(['floor_strike']);
    hub.noteFreshRead('M1', ['floor_strike'], clock + 5_000); // asked for as the message came, less the margin: which came first is unknown
    expect(marks(hub)).toEqual(['floor_strike']);
    hub.noteFreshRead('M1', ['floor_strike'], clock + 5_001);
    expect(marks(hub)).toEqual([]);
  });

  it('clears the additional_metadata mark when a fresh read gave all four strike fields readable, and not before', () => {
    let clock = NOW;
    const { hub, subscribe } = harness({ now: () => clock });
    subscribe(1, { bars: false });
    hub.onData(lifecycle('created', { eventTicker: 'E1', unreadable: ['additional_metadata'] }));
    clock += 10_000;
    hub.noteFreshRead('M1', ['strike_type', 'floor_strike', 'cap_strike'], clock); // custom_strike not read
    expect(marks(hub)).toEqual(['additional_metadata']);
    hub.noteFreshRead('M1', ['strike_type', 'floor_strike', 'cap_strike', 'custom_strike'], clock - 10_000); // asked too early to speak for it
    expect(marks(hub)).toEqual(['additional_metadata']);
    hub.noteFreshRead('M1', ['strike_type', 'floor_strike', 'cap_strike', 'custom_strike'], clock);
    expect(marks(hub)).toEqual([]);
  });

  it('does not mark additional_metadata for a metadata_updated, which Kalshi sends none on (its strikes are at the top)', () => {
    const { hub, subscribe } = harness();
    subscribe();
    hub.onData(meta({ floorStrike: '2', unreadable: ['additional_metadata'] }));
    expect(hub.marketInfo('M1')).toMatchObject({ strikes: { floorStrike: '2' }, unreadable: [] });
    // A field it could not read in the strikes still marks, and a `created`'s unreadable additional_metadata still does.
    hub.onData(meta({ unreadable: ['additional_metadata', 'cap_strike'] }));
    expect(marks(hub)).toEqual(['cap_strike']);
    hub.onData(lifecycle('created', { eventTicker: 'E1', unreadable: ['additional_metadata'] }));
    expect(marks(hub)).toEqual(['additional_metadata', 'cap_strike']);
  });

  it('ignores a request time that is not a finite number, rather than clearing every mark', () => {
    let clock = NOW;
    const { hub, subscribe } = harness({ now: () => clock });
    subscribe(1, { bars: false });
    const seen: LiveMarketInfo[] = [];
    hub.onMarketChange('M1', (i) => seen.push(i));
    hub.onData(meta({ floorStrike: '2', unreadable: ['floor_strike', 'cap_strike'] }));
    clock += 60_000;
    seen.length = 0;
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      hub.noteFreshRead('M1', ['floor_strike', 'cap_strike', 'price_ranges'], bad);
    }
    expect(marks(hub)).toEqual(['cap_strike', 'floor_strike']);
    expect(hub.marketInfo('M1')?.strikes.floorStrike).toBe('2'); // the live value is not dropped either
    expect(seen).toEqual([]);
    hub.noteFreshRead('M1', ['floor_strike', 'cap_strike'], clock); // a real time still works
    expect(marks(hub)).toEqual([]);
  });

  it("keeps one market's marks apart from another's: a fresh read of M2 leaves M1's mark", () => {
    let clock = NOW;
    const { hub, subscribe } = harness({ now: () => clock });
    subscribe(1, { bars: false });
    subscribe(2, { ticker: 'M2', bars: false });
    hub.onData(meta({ unreadable: ['floor_strike'] }));
    hub.onData(lifecycle('metadata_updated', { ticker: 'M2', strikes: { strikeType: null, floorStrike: null, capStrike: null, customStrike: null }, unreadable: ['floor_strike'] }));
    clock += 10_000;
    hub.noteFreshRead('M2', ['floor_strike'], clock);
    expect(hub.marketInfo('M2')?.unreadable).toEqual([]);
    expect(marks(hub)).toEqual(['floor_strike']);
    hub.noteFreshRead('M1', ['floor_strike'], clock);
    expect(marks(hub)).toEqual([]);
  });

  it('drops the live strikes and tick bands that arrived before the read\'s cutoff, so the newer row wins, and keeps the later ones', () => {
    let clock = NOW;
    const { hub, subscribe } = harness({ now: () => clock });
    subscribe(1, { bars: false });
    const seen: LiveMarketInfo[] = [];
    hub.onMarketChange('M1', (i) => seen.push(i));
    hub.onData(lifecycle('created', { eventTicker: 'E1', priceLevelStructure: 'linear_cent', priceRanges: [{ start: 0, end: 10000, step: 100 }], strikes })); // at NOW
    clock += 3_000;
    hub.onData(meta({ floorStrike: '96000' })); // at NOW + 3 s
    clock += 3_500;
    seen.length = 0;
    hub.noteFreshRead('M1', [], clock); // cutoff NOW + 1.5 s: the created message's values are older, the floor update is not
    expect(hub.marketInfo('M1')).toMatchObject({
      priceLevelStructure: null,
      priceRanges: null,
      strikes: { strikeType: null, floorStrike: '96000', capStrike: null, customStrike: null },
      unreadable: [],
    });
    expect(seen).toHaveLength(1);
    hub.noteFreshRead('M1', [], clock); // nothing older is left: no news
    expect(seen).toHaveLength(1);
    clock += 10_000;
    hub.noteFreshRead('M1', [], clock); // now the floor update is older than the cutoff too
    expect(hub.marketInfo('M1')?.strikes.floorStrike).toBeNull();
    // Later messages are held again, and dated afresh.
    hub.onData(meta({ capStrike: '7' }));
    expect(hub.marketInfo('M1')?.strikes.capStrike).toBe('7');
  });

  it('tracks each field on its own', () => {
    let clock = NOW;
    const { hub, subscribe } = harness({ now: () => clock });
    subscribe(1, { bars: false });
    hub.onData(meta({ unreadable: ['floor_strike', 'strike_type'] }));
    hub.onData(meta({ unreadable: ['cap_strike'] }));
    hub.onData(lifecycle('price_level_structure_updated', { unreadable: ['price_ranges'] }));
    expect(marks(hub)).toEqual(['cap_strike', 'floor_strike', 'price_ranges', 'strike_type']);
    hub.onData(meta({ capStrike: '9' }));
    expect(marks(hub)).toEqual(['floor_strike', 'price_ranges', 'strike_type']);
    clock += 10_000;
    hub.noteFreshRead('M1', ['price_ranges'], clock);
    expect(marks(hub)).toEqual(['floor_strike', 'strike_type']);
    hub.onData(meta({ strikeType: 'between' }));
    expect(marks(hub)).toEqual(['floor_strike']);
  });

  describe('the arrival times of live values', () => {
    const bands = [{ start: 0, end: 10000, step: 100 }];
    /** A hub whose clock the test sets, and a listener on M1. */
    const setup = () => {
      let clock = NOW;
      const h = harness({ now: () => clock });
      const stop = h.subscribe(1, { bars: false });
      const seen: LiveMarketInfo[] = [];
      h.hub.onMarketChange('M1', (i) => seen.push(i));
      return { ...h, stop, seen, at: (ms: number) => (clock = NOW + ms) };
    };

    it('keeps a live value that arrived exactly at the cutoff, and drops one a millisecond before it', () => {
      const { hub } = setup();
      hub.onData(meta({ floorStrike: '5' })); // at NOW
      hub.noteFreshRead('M1', [], NOW + 5_000); // the cutoff is NOW: the read may not reflect a value that came then
      expect(hub.marketInfo('M1')?.strikes.floorStrike).toBe('5');
      hub.noteFreshRead('M1', [], NOW + 5_001);
      expect(hub.marketInfo('M1')?.strikes.floorStrike).toBeNull();
    });

    it('drops each live strike field, custom_strike included', () => {
      const { hub } = setup();
      hub.onData(lifecycle('created', { eventTicker: 'E1', strikes: { ...strikes, customStrike: '{"a":1}' } }));
      hub.noteFreshRead('M1', [], NOW + 10_000);
      expect(hub.marketInfo('M1')?.strikes).toEqual({ strikeType: null, floorStrike: null, capStrike: null, customStrike: null });
    });

    it('does not date a field that a message leaves out: its old value goes with its old date', () => {
      const { hub, at } = setup();
      hub.onData(lifecycle('created', { eventTicker: 'E1', strikes })); // every field at NOW
      at(10_000);
      hub.onData(meta({ capStrike: '7' })); // the floor and the type are left out, and held
      hub.noteFreshRead('M1', [], NOW + 12_000); // the cutoff is NOW + 7 s: the created values are older, the cap is not
      expect(hub.marketInfo('M1')?.strikes).toEqual({ strikeType: null, floorStrike: null, capStrike: '7', customStrike: null });
    });

    it('keeps the date of tick bands that a message without bands leaves in place, so a read still drops them', () => {
      const { hub, at } = setup();
      hub.onData(lifecycle('price_level_structure_updated', { priceLevelStructure: 'linear_cent', priceRanges: bands })); // at NOW
      at(10_000);
      hub.onData(lifecycle('created', { eventTicker: 'E1', strikes })); // no bands: the old ones are held, and still old
      expect(hub.marketInfo('M1')?.priceRanges).toEqual(bands);
      hub.noteFreshRead('M1', [], NOW + 12_000);
      expect(hub.marketInfo('M1')?.priceRanges).toBeNull();
    });

    it('takes away the date of a value that a whole replacement took away, so a later read has nothing to report', () => {
      const { hub, seen } = setup();
      hub.onData(lifecycle('created', { eventTicker: 'E1', priceRanges: bands }));
      hub.onData(lifecycle('price_level_structure_updated', { priceLevelStructure: null, priceRanges: null })); // the bands are gone, and marked
      expect(hub.marketInfo('M1')).toMatchObject({ priceRanges: null, unreadable: ['price_ranges'] });
      const before = seen.length;
      hub.noteFreshRead('M1', [], NOW + 20_000); // a read that gave no steps clears nothing
      expect(seen).toHaveLength(before);
      expect(marks(hub)).toEqual(['price_ranges']);
    });

    describe('a price structure update without readable steps', () => {
      it('marks price_ranges unreadable, and drops the steps held, so the event view cannot fall back to an earlier read', () => {
        const { hub } = setup();
        hub.onData(lifecycle('created', { eventTicker: 'E1', priceRanges: bands }));
        expect(marks(hub)).toEqual([]);
        hub.onData(lifecycle('price_level_structure_updated', { priceLevelStructure: 'tapered_deci_cent' })); // no price_ranges at all
        expect(marks(hub)).toEqual(['price_ranges']);
        expect(hub.marketInfo('M1')).toMatchObject({ priceLevelStructure: 'tapered_deci_cent', priceRanges: null, unreadable: ['price_ranges'] });
      });

      it('is cleared by a later update that carries readable steps, which are then the live ones', () => {
        const { hub } = setup();
        hub.onData(lifecycle('price_level_structure_updated', { priceLevelStructure: 'linear_cent' }));
        expect(marks(hub)).toEqual(['price_ranges']);
        hub.onData(lifecycle('price_level_structure_updated', { priceLevelStructure: 'linear_cent', priceRanges: bands }));
        expect(marks(hub)).toEqual([]);
        expect(hub.marketInfo('M1')?.priceRanges).toEqual(bands);
      });

      it('is cleared by a fresh read that gave steps and was asked for after the message, and not by one asked for before', () => {
        const { hub, at } = setup();
        at(10_000);
        hub.onData(lifecycle('price_level_structure_updated', { priceLevelStructure: 'linear_cent' })); // marked at NOW + 10 s
        hub.noteFreshRead('M1', ['price_ranges'], NOW + 15_000); // the cutoff is the mark's own time: the read may not reflect it
        expect(marks(hub)).toEqual(['price_ranges']);
        hub.noteFreshRead('M1', ['price_ranges'], NOW + 15_001);
        expect(marks(hub)).toEqual([]);
      });

      it('is not cleared by a message that leaves the steps out', () => {
        const { hub } = setup();
        hub.onData(lifecycle('price_level_structure_updated', { priceLevelStructure: 'linear_cent' }));
        hub.onData(meta({ floorStrike: '1' })); // a metadata update says nothing of the steps
        hub.onData(lifecycle('close_date_updated', { closeTs: 1_900_000_000 }));
        hub.onData(lifecycle('created', { eventTicker: 'E1', strikes })); // a created without steps
        expect(marks(hub)).toEqual(['price_ranges']);
      });

      it('is not cleared by a message of another kind, even one that carries steps (only created and a structure update speak for them)', () => {
        const { hub } = setup();
        hub.onData(lifecycle('price_level_structure_updated', { priceLevelStructure: 'linear_cent' }));
        // The parser reads steps on those two events only, so this is a message the hub is handed directly: it must still not take it as news of the steps.
        hub.onData(lifecycle('metadata_updated', { strikes, priceRanges: bands }));
        expect(marks(hub)).toEqual(['price_ranges']);
        expect(hub.marketInfo('M1')).toMatchObject({ priceRanges: null, unreadable: ['price_ranges'] });
      });
    });

    it('forgets the arrival times with the market, so a market that comes back has none left over', async () => {
      let clock = NOW;
      const { hub, subscribe } = harness({ now: () => clock });
      const seen: LiveMarketInfo[] = [];
      hub.onMarketChange('M1', (i) => seen.push(i));
      const stop = subscribe(1, { bars: false });
      hub.onData(lifecycle('created', { eventTicker: 'E1', priceRanges: bands, strikes }));
      stop();
      await vi.advanceTimersByTimeAsync(30_000); // the grace ends: the market's live info goes
      clock = NOW + 40_000;
      subscribe(2, { bars: false });
      hub.onData(meta({ capStrike: '7' }));
      const before = seen.length;
      hub.noteFreshRead('M1', [], clock + 5_000); // the cutoff is the cap's own date: it stays, and nothing else is held
      expect(hub.marketInfo('M1')?.strikes.capStrike).toBe('7');
      expect(seen).toHaveLength(before);
    });

    it('clears no mark for a field that a message leaves out, the custom_strike and tick band marks included', () => {
      const { hub } = setup();
      hub.onData(meta({ unreadable: ['custom_strike'] }));
      hub.onData(lifecycle('price_level_structure_updated', { priceLevelStructure: 'linear_cent', unreadable: ['price_ranges'] }));
      hub.onData(meta({ floorStrike: '1' })); // the custom strike left out
      hub.onData(lifecycle('price_level_structure_updated', { priceLevelStructure: 'linear_cent' })); // the bands left out
      expect(marks(hub)).toEqual(['custom_strike', 'price_ranges']);
      hub.onData(meta({ customStrike: '{"a":1}' }));
      hub.onData(lifecycle('price_level_structure_updated', { priceLevelStructure: 'linear_cent', priceRanges: bands }));
      expect(marks(hub)).toEqual([]);
    });
  });

  it('keeps the marks through the grace, and drops them with the market\'s other live info when it ends', async () => {
    const { hub, subscribe } = harness();
    const unreadableFloor = meta({ unreadable: ['floor_strike'] });
    let stop = subscribe(1, { bars: false });
    hub.onData(unreadableFloor);
    stop();
    await vi.advanceTimersByTimeAsync(10_000);
    stop = subscribe(2, { bars: false }); // back within the grace
    expect(marks(hub)).toEqual(['floor_strike']);
    stop();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(hub.marketInfo('M1')).toBeUndefined();
    subscribe(3, { bars: false });
    hub.onData(lifecycle('close_date_updated', { closeTs: 300 }));
    expect(hub.marketInfo('M1')).toMatchObject({ closeTs: 300, unreadable: [] }); // the old mark is not brought back
  });
});

describe('what a market listener is handed', () => {
  it('is its own copy: a listener that changes it changes neither the next listener, the next market, nor the hub', () => {
    const { hub, subscribe } = harness();
    subscribe(1, { ticker: 'M1' });
    subscribe(2, { ticker: 'M2' });
    hub.onMarketChange('M1', (info) => {
      info.strikes.strikeType = 'tampered';
      info.unreadable.push('floor_strike');
    });
    const second: LiveMarketInfo[] = [];
    hub.onMarketChange('M1', (info) => second.push(info));
    const third: LiveMarketInfo[] = [];
    hub.onMarketChange('M2', (info) => third.push(info));
    // Neither market has said anything yet: both start from nothing, so the first copy is the one that could leak.
    hub.onData(lifecycle('close_date_updated', { ticker: 'M1', closeTs: 2_000_000_000 }));
    hub.onData(lifecycle('close_date_updated', { ticker: 'M2', closeTs: 2_000_000_000 }));
    expect(second[0]!.strikes).toEqual({ strikeType: null, floorStrike: null, capStrike: null, customStrike: null });
    expect(second[0]!.unreadable).toEqual([]);
    expect(third[0]!.strikes).toEqual({ strikeType: null, floorStrike: null, capStrike: null, customStrike: null });
    expect(hub.marketInfo('M1')?.strikes.strikeType).toBeNull();
    expect(hub.marketInfo('M1')?.unreadable).toEqual([]);
    expect(hub.marketInfo('M2')?.strikes.strikeType).toBeNull();
    // A later message's copy is not affected by an earlier one's changes either.
    hub.onData(lifecycle('close_date_updated', { ticker: 'M1', closeTs: 2_000_000_100 }));
    expect(second[1]!.strikes.strikeType).toBeNull();
  });
});
