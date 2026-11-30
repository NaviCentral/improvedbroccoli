import { DEFAULT_SETTINGS, type AppSettings } from '@improvedbroccoli/protocol';
import { describe, expect, it } from 'vitest';
import { createAppSettingsStore, type SettingsApi } from './app-settings-store';
import { tick } from './test-support/wait';

const withBankroll = (bankroll: number): AppSettings => ({ ...DEFAULT_SETTINGS, bankroll });

/** A fake core whose loads are answered by hand, in any order, each with what the core held when it was asked. */
function fakeApi() {
  const loads: { reply: { settings: AppSettings }; answer: () => void; fail: () => void }[] = [];
  const saves: AppSettings[] = [];
  let held = DEFAULT_SETTINGS;
  const api: SettingsApi = {
    load: () => {
      const reply = { settings: held };
      return new Promise((resolve, reject) => loads.push({ reply, answer: () => resolve(reply), fail: () => reject(new Error('could not read')) }));
    },
    save: async (settings) => {
      saves.push(settings);
      held = settings;
      return { settings };
    },
  };
  return { api, loads, saves };
}

describe('the app settings store', () => {
  it('only the latest load counts: an older load answering late changes nothing', async () => {
    const { api, loads } = fakeApi();
    const store = createAppSettingsStore(api);
    store.ensureLoaded();
    store.reload();
    expect(loads).toHaveLength(2);
    loads[1]!.reply.settings = withBankroll(2);
    loads[1]!.answer();
    await tick();
    loads[0]!.reply.settings = withBankroll(1);
    loads[0]!.answer();
    await tick();
    expect(store.getSnapshot().state).toBe('ready');
    expect(store.getSnapshot().settings.bankroll).toBe(2);
  });

  it('a save answered while a load is in flight is not overwritten by that load, which asked before the save', async () => {
    const { api, loads } = fakeApi();
    const store = createAppSettingsStore(api);
    store.ensureLoaded();
    loads[0]!.answer();
    await tick();
    store.reload(); // asked while the core held the defaults
    const refused = await store.save(withBankroll(500));
    expect(refused).toBeUndefined();
    expect(store.getSnapshot().settings.bankroll).toBe(500);
    loads[1]!.answer(); // the older reply, with the defaults
    await tick();
    expect(store.getSnapshot().settings.bankroll).toBe(500);
    expect(store.getSnapshot().state).toBe('ready');
  });

  it('a save answered while a load is in flight lets the next ensureLoaded do nothing (the settings are ready)', async () => {
    const { api, loads } = fakeApi();
    const store = createAppSettingsStore(api);
    store.ensureLoaded();
    loads[0]!.answer();
    await tick();
    store.reload();
    await store.save(withBankroll(7));
    store.ensureLoaded();
    expect(loads).toHaveLength(2);
  });

  it('refuses a save before the settings are read, so the defaults never overwrite what the core holds', async () => {
    const { api, loads, saves } = fakeApi();
    const store = createAppSettingsStore(api);
    expect(await store.save(withBankroll(9))).toBe('settings not read yet');
    store.ensureLoaded();
    expect(await store.save(withBankroll(9))).toBe('settings not read yet');
    expect(saves).toEqual([]);
    expect(store.getSnapshot().error).toBe('settings not read yet');
    loads[0]!.fail();
    await tick();
    expect(store.getSnapshot().state).toBe('failed');
    expect(await store.save(withBankroll(9))).toBe('settings not read yet');
    expect(saves).toEqual([]);
  });

  it('carries the page settings: their defaults, and a save that keeps each of them', async () => {
    expect(DEFAULT_SETTINGS).toMatchObject({ gridColumns: null, valueAgainst: 'fair', replaceDefault: 'replace', alertSounds: true });
    const { api, loads, saves } = fakeApi();
    const store = createAppSettingsStore(api);
    store.ensureLoaded();
    loads[0]!.answer();
    await tick();
    const changed: AppSettings = { ...DEFAULT_SETTINGS, gridColumns: ['outcome', 'bid', 'ask'], valueAgainst: 'mine', replaceDefault: 'new', alertSounds: false };
    expect(await store.save(changed)).toBeUndefined();
    expect(saves).toEqual([changed]);
    expect(store.getSnapshot().settings).toEqual(changed);
  });
});
