/**
 * The status markers under the environment band (docs/stopping.md, "The status markers"; KaDesk's decision 62 point 4): the kill switch (its band,
 * its press and its re-arm), the trading lock, the production orders marker and the pause marker. Each is a band with role "status" and an
 * aria-label, except the lock and production orders chips, which are buttons that set them (Kenning's decision 55); the kill switch's notes are plain
 * text beside its button. Synthetic states only.
 * The fake core's kill switch changes no state by itself: `desk.setKillSwitch` is what main's broadcast would be.
 */
import type { Page } from '@playwright/test';
import { type KillSwitchState, type RearmOutcome } from '@improvedbroccoli/protocol';
import { expect, test } from './fixtures';

const ARMED: KillSwitchState = { latched: false, saving: false, triggerPending: false, rearming: false };
const LATCHED: KillSwitchState = { ...ARMED, latched: true };

const killBand = (page: Page, text: string) => page.getByRole('status', { name: `Kill switch: ${text}`, exact: true });
const anyKillBand = (page: Page) => page.getByRole('status', { name: /^Kill switch: /, });
const killButton = (page: Page) => page.getByRole('button', { name: 'KILL SWITCH', exact: true });
const rearmButton = (page: Page) => page.getByRole('button', { name: 'Re-arm…', exact: true });
// The lock and production orders chips are buttons whose label is their state, then what a click does ("Trading lock: LOCKED. Click to unlock trading.").
const chip = (page: Page, label: string, text: string) =>
  page.getByRole('button', { name: new RegExp(`^${label}: ${text.replace(/[()]/g, '\\$&')}(\\.|$)`) });
const lockBand = (page: Page, text: string) => chip(page, 'Trading lock', text);
const productionBand = (page: Page, text: string) => chip(page, 'Production orders', text);
const confirmBox = (page: Page) => page.getByTestId('confirm-dialog-box');
const confirmYes = (page: Page) => page.getByTestId('confirm-ok');
const cancel = (page: Page) => page.getByRole('button', { name: 'Cancel', exact: true });
const pauseBand = (page: Page, text: string) => page.getByRole('status', { name: `Pause: ${text}`, exact: true });
const anyPauseBand = (page: Page) => page.getByRole('status', { name: /^Pause: / });

/** The kill switch's own group at the status line's far right: the KILL SWITCH button and its notes and warnings. Other alerts on the page are not its. */
const killBar = (page: Page) => killButton(page).locator('..');
/** The page's promise chains (a press, then its refresh) are microtasks: a timer's round trip inside the page means they have run. */
const settle = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));

const DIDNT_ACCEPT ="Main didn't accept the kill switch. Use the tray or the hotkey Ctrl+Alt+Shift+K.";
const DIDNT_ACCEPT_NO_HOTKEY = "Main didn't accept the kill switch. Use the tray.";

// The kill switch's bar -----------------------------------------------------------------------------------------------------------------

test.describe('the kill switch armed', () => {
  test.use({ deskOptions: { killSwitch: ARMED } });

  test('armed: the KILL SWITCH button is there, and there is no LATCHED band and no Re-arm', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();

    await expect(killButton(page)).toBeVisible();
    await expect(anyKillBand(page)).toHaveCount(0);
    await expect(rearmButton(page)).toHaveCount(0);
  });

  test('a change through setKillSwitch: latched shows the LATCHED band with Re-arm, and armed again takes both away', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();
    await expect(anyKillBand(page)).toHaveCount(0);

    await desk.setKillSwitch(LATCHED);
    await expect(killBand(page, 'LATCHED')).toBeVisible();
    await expect(killBand(page, 'LATCHED').getByText('LATCHED', { exact: true })).toBeVisible();
    await expect(killBand(page, 'LATCHED').getByRole('button', { name: 'Re-arm…', exact: true })).toBeEnabled();

    await desk.setKillSwitch(ARMED);
    await expect(anyKillBand(page)).toHaveCount(0);
    await expect(rearmButton(page)).toHaveCount(0);
  });

  test('the band adds TRIPPED, TRIGGER PENDING and SAVING as the state says', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();

    await desk.setKillSwitch({ ...LATCHED, tripped: true });
    await expect(killBand(page, 'LATCHED · TRIPPED')).toBeVisible();

    await desk.setKillSwitch({ ...LATCHED, triggerPending: true, saving: true });
    await expect(killBand(page, 'LATCHED · TRIGGER PENDING · SAVING')).toBeVisible();
    await expect(killBand(page, 'LATCHED · TRIPPED')).toHaveCount(0);
  });

  test('a trigger pending with the latch not set still shows the band, with no Re-arm', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();

    await desk.setKillSwitch({ ...ARMED, triggerPending: true });
    await expect(killBand(page, 'LATCHED · TRIGGER PENDING')).toBeVisible();
    await expect(rearmButton(page)).toHaveCount(0);
  });

  test('a re-arm under way (its confirmation open) turns Re-arm off', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();

    await desk.setKillSwitch({ ...LATCHED, rearming: true });
    await expect(killBand(page, 'LATCHED')).toBeVisible();
    await expect(rearmButton(page)).toBeDisabled();

    await desk.setKillSwitch(LATCHED);
    await expect(rearmButton(page)).toBeEnabled();
  });

  test('a hotkey main could not register is warned about, beside the button', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();
    const warning = 'The kill switch hotkey Ctrl+Alt+Shift+K is unavailable: another program holds it. Use the KILL SWITCH button or the tray.';
    await expect(page.getByText(warning)).toHaveCount(0);

    await desk.setKillSwitch({ ...ARMED, hotkey: 'unavailable' });
    await expect(page.getByRole('alert').filter({ hasText: warning })).toBeVisible();

    await desk.setKillSwitch({ ...ARMED, hotkey: 'registered' });
    await expect(page.getByText(warning)).toHaveCount(0);
  });
});

test.describe('the kill switch latched', () => {
  test.use({ deskOptions: { killSwitch: LATCHED } });

  test('latched from the start: the LATCHED band shows with Re-arm', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();

    await expect(killBand(page, 'LATCHED')).toBeVisible();
    await expect(rearmButton(page)).toBeEnabled();
    await expect(killButton(page)).toBeVisible();
  });
});

test.describe('no kill switch in the bridge', () => {
  test('the page says LATCH STATUS UNKNOWN, and a press says main cannot be reached and calls nothing', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();

    await expect(killBand(page, 'LATCH STATUS UNKNOWN')).toBeVisible();
    await killButton(page).click();
    await expect(page.getByRole('alert').filter({ hasText: DIDNT_ACCEPT })).toBeVisible();
    // With no kill switch API there is nothing for the fake to record: the "calls nothing" side is shown where the API exists (below).
  });
});

test.describe('a kill switch in the bridge whose state is unknown', () => {
  test.describe('and a press main takes', () => {
    test.use({ deskOptions: { killSwitch: 'unknown', killSwitchPress: true } });

    test('the page says LATCH STATUS UNKNOWN, and a press still asks main', async ({ page, desk }) => {
      await page.goto('/');
      await desk.flush();
      await expect(killBand(page, 'LATCH STATUS UNKNOWN')).toBeVisible();
      await expect(rearmButton(page)).toHaveCount(0);
      expect(await desk.bridgeCalls()).not.toContain('killSwitch.press');

      await killButton(page).click();
      await expect.poll(() => desk.bridgeCalls()).toContain('killSwitch.press');
      await settle(page);
      // Main took it: no refusal. Its state is still unknown, so the band says so.
      await expect(killBar(page).getByRole('alert')).toHaveCount(0);
      await expect(killBand(page, 'LATCH STATUS UNKNOWN')).toBeVisible();

      // Once main answers, the band follows the state.
      await desk.setKillSwitch(LATCHED);
      await expect(killBand(page, 'LATCHED')).toBeVisible();
      await expect(killBand(page, 'LATCH STATUS UNKNOWN')).toHaveCount(0);
    });
  });

  test.describe('and a press main does not take', () => {
    test.use({ deskOptions: { killSwitch: 'unknown', killSwitchPress: false } });

    test('a press asks main and the refusal is said, with the band still unknown', async ({ page, desk }) => {
      await page.goto('/');
      await desk.flush();
      await killButton(page).click();
      await expect.poll(() => desk.bridgeCalls()).toContain('killSwitch.press');
      await expect(killBar(page).getByRole('alert').filter({ hasText: DIDNT_ACCEPT })).toBeVisible();
      await expect(killBand(page, 'LATCH STATUS UNKNOWN')).toBeVisible();
    });
  });
});

// The press ---------------------------------------------------------------------------------------------------------------------------

test.describe('a press that main took', () => {
  test.use({ deskOptions: { killSwitch: ARMED, killSwitchPress: true } });

  test('records killSwitch.press, says nothing, and shows no band until main says latched', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();
    expect(await desk.bridgeCalls()).not.toContain('killSwitch.press');

    await killButton(page).click();
    await expect.poll(() => desk.bridgeCalls()).toContain('killSwitch.press');

    // The page asked main again after the press: the fake's state did not change, so it shows what main still says, and no refusal.
    await settle(page);
    await expect(killBar(page).getByRole('alert')).toHaveCount(0);
    await expect(anyKillBand(page)).toHaveCount(0);

    // Main's broadcast of the latch is what the band shows.
    await desk.setKillSwitch(LATCHED);
    await expect(killBand(page, 'LATCHED')).toBeVisible();
    expect((await desk.bridgeCalls()).filter((c) => c === 'killSwitch.press')).toHaveLength(1);
  });
});

test.describe('a press that main did not take', () => {
  test.use({ deskOptions: { killSwitch: ARMED, killSwitchPress: false } });

  test('records killSwitch.press and says to use the tray or the hotkey', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();

    await killButton(page).click();
    await expect.poll(() => desk.bridgeCalls()).toContain('killSwitch.press');
    await expect(page.getByRole('alert').filter({ hasText: DIDNT_ACCEPT })).toBeVisible();
    // Nothing latched: the band stays away.
    await expect(anyKillBand(page)).toHaveCount(0);
  });

  test('with the hotkey unavailable, the hotkey is not offered as a way out', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();
    await desk.setKillSwitch({ ...ARMED, hotkey: 'unavailable' });
    await expect(killBar(page).getByRole('alert')).toHaveCount(1);

    await killButton(page).click();
    await expect.poll(() => desk.bridgeCalls()).toContain('killSwitch.press');
    await expect(page.getByRole('alert').filter({ hasText: DIDNT_ACCEPT_NO_HOTKEY })).toBeVisible();
    await expect(page.getByText(DIDNT_ACCEPT)).toHaveCount(0);
  });

  test('a second press records a second killSwitch.press and the refusal is said again', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();
    await killButton(page).click();
    await expect(page.getByRole('alert').filter({ hasText: DIDNT_ACCEPT })).toBeVisible();

    // A press clears the note first: with the refusal answered again it comes back, so check the count of presses instead of the text.
    await killButton(page).click();
    await expect.poll(async () => (await desk.bridgeCalls()).filter((c) => c === 'killSwitch.press').length).toBe(2);
    await expect(page.getByRole('alert').filter({ hasText: DIDNT_ACCEPT })).toBeVisible();
  });
});

// The re-arm --------------------------------------------------------------------------------------------------------------------------

/** What the page says for each outcome main can answer a re-arm with, while the state stays latched (the fake's re-arm changes nothing). */
const REARM_WORDS: ReadonlyArray<{ outcome: RearmOutcome | null; text: string | null }> = [
  { outcome: 'not-latched', text: 'Not latched: nothing to re-arm.' },
  { outcome: 'trigger-pending', text: "Can't re-arm while a trigger is pending: Kalshi hasn't confirmed it yet." },
  { outcome: 'busy', text: 'A re-arm is already open.' },
  { outcome: 'latched-again', text: 'The kill switch was pressed during the re-arm: still latched.' },
  { outcome: 'not-saved', text: "The re-arm couldn't be saved: still latched." },
  { outcome: 'not-asked', text: "The confirmation couldn't be shown: still latched." },
  { outcome: 'reset-failed', text: "An order group couldn't be reset on Kalshi: still latched. Try again." },
  { outcome: 'orders-rest', text: 'An order improvedbroccoli placed still rests on Kalshi: still latched. Cancel it on Kalshi, or wait a moment, then try again.' },
  {
    outcome: 'rest-unchecked',
    text: "improvedbroccoli couldn't check that none of its orders rests on Kalshi (the core is hung, dead, can't reach Kalshi, or has no read key): still latched. Try again.",
  },
  // No answer from main: the words for a request main did not accept.
  { outcome: null, text: "Main didn't accept the request." },
  // A cancelled confirmation says nothing; a 'rearmed' that the state does not back (still latched) says nothing either.
  { outcome: 'cancelled', text: null },
  { outcome: 'rearmed', text: null },
];

for (const { outcome, text } of REARM_WORDS) {
  test.describe(`a re-arm answered ${outcome === null ? 'with nothing (null)' : `'${outcome}'`}`, () => {
    test.use({ deskOptions: { killSwitch: LATCHED, rearmOutcome: outcome } });

    test(text === null ? 'records killSwitch.rearm and says nothing: the band stays' : `records killSwitch.rearm and says: ${text}`, async ({ page, desk }) => {
      await page.goto('/');
      await desk.flush();
      const note = page.getByText(text ?? 'zzz-never-shown');
      await rearmButton(page).click();
      await expect.poll(() => desk.bridgeCalls()).toContain('killSwitch.rearm');
      // The button is off while the page asks and reads the state again; it is back when the outcome has settled.
      await expect(rearmButton(page)).toBeEnabled();

      if (text === null) {
        // No note of any kind (the notes' phrases all end in a full stop or "again."), and the latch band is still up.
        await expect(page.getByText(/Re-armed|Not latched|still latched|Main didn't accept the request|re-arm is already open|can't re-arm/i)).toHaveCount(0);
      } else {
        await expect(note).toBeVisible();
      }
      await expect(killBand(page, 'LATCHED')).toBeVisible();
    });
  });
}

test.describe('a re-arm that main did carry out', () => {
  // Main's re-arm unlatches before it answers: the fake's `rearmState` is the state it sets (its listeners hear it) before rearm() resolves
  // 'rearmed'. The page's own onRearm, refresh and note do the rest.
  test.use({ deskOptions: { killSwitch: LATCHED, rearmOutcome: 'rearmed', rearmState: ARMED } });

  test("'rearmed' with the state now armed: Re-armed. shows and the band goes", async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();
    await expect(killBand(page, 'LATCHED')).toBeVisible();

    await rearmButton(page).click();
    await expect(page.getByText('Re-armed.')).toBeVisible();
    await expect(anyKillBand(page)).toHaveCount(0);
    expect(await desk.bridgeCalls()).toContain('killSwitch.rearm');
  });
});

test.describe('a re-arm answered rearmed while main still says latched', () => {
  test.use({ deskOptions: { killSwitch: LATCHED, rearmOutcome: 'rearmed' } });

  test('shows no Re-armed. then, and none later either, even when the state goes to armed', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();
    await rearmButton(page).click();
    await expect(rearmButton(page)).toBeEnabled();
    // 'rearmed' while the state still says latched shows nothing.
    await expect(page.getByText('Re-armed.')).toHaveCount(0);

    // A new state key (a trigger pending) and then back: nothing from the old answer appears.
    await desk.setKillSwitch({ ...LATCHED, triggerPending: true });
    await desk.setKillSwitch(LATCHED);
    await expect(page.getByText('Re-armed.')).toHaveCount(0);

    // Now armed: the note is keyed to the state it was made in (latched), so the old 'rearmed' answer must not show Re-armed. here.
    await desk.setKillSwitch(ARMED);
    await expect(anyKillBand(page)).toHaveCount(0);
    await expect(page.getByText('Re-armed.')).toHaveCount(0);
  });
});

test.describe('a note belongs to the state it was made in', () => {
  test.use({ deskOptions: { killSwitch: LATCHED, rearmOutcome: 'busy' } });

  test('a change of the state (trigger pending) takes the re-arm note away', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();
    await rearmButton(page).click();
    await expect(page.getByText('A re-arm is already open.')).toBeVisible();

    await desk.setKillSwitch({ ...LATCHED, triggerPending: true });
    await expect(killBand(page, 'LATCHED · TRIGGER PENDING')).toBeVisible();
    await expect(page.getByText('A re-arm is already open.')).toHaveCount(0);
  });
});

// The trading lock --------------------------------------------------------------------------------------------------------------------

test.describe('the trading lock', () => {
  test.describe('locked', () => {
    test.use({ deskOptions: { tradingLock: { locked: true, saving: false } } });

    test('shows LOCKED, with SAVING while the change is not on disk, and UNLOCKED once unlocked', async ({ page, desk }) => {
      await page.goto('/');
      await desk.flush();
      await expect(lockBand(page, 'LOCKED')).toHaveText('LOCKED');

      await desk.setTradingLock({ locked: true, saving: true });
      await expect(lockBand(page, 'LOCKED · SAVING')).toBeVisible();
      await expect(lockBand(page, 'LOCKED')).toHaveCount(0);

      await desk.setTradingLock({ locked: false, saving: false });
      await expect(lockBand(page, 'UNLOCKED')).toBeVisible();
      await expect(lockBand(page, 'LOCKED')).toHaveCount(0);

      await desk.setTradingLock({ locked: true, saving: false });
      await expect(lockBand(page, 'LOCKED')).toBeVisible();
    });
  });

  test.describe('unlocked', () => {
    test.use({ deskOptions: { tradingLock: { locked: false, saving: false } } });

    test('shows TRADING, and LOCKED when main sets the lock', async ({ page, desk }) => {
      await page.goto('/');
      await desk.flush();
      await expect(lockBand(page, 'UNLOCKED')).toBeVisible();

      await desk.setTradingLock({ locked: true, saving: false });
      await expect(lockBand(page, 'LOCKED')).toBeVisible();
    });

    test('a click locks at once; unlocking asks first: Cancel changes nothing, a refused unlock says so, Unlock trading unlocks', async ({ page, desk }) => {
      await page.goto('/');
      await desk.flush();
      await lockBand(page, 'UNLOCKED').click();
      await expect(lockBand(page, 'LOCKED')).toBeVisible();
      expect(await desk.bridgeCalls()).toEqual(['tradingLock.lock']);

      await lockBand(page, 'LOCKED').click();
      await expect(confirmBox(page)).toContainText('Unlock trading in PRODUCTION?');
      await cancel(page).click();
      await expect(confirmBox(page)).toHaveCount(0);
      expect(await desk.bridgeCalls()).toEqual(['tradingLock.lock']);

      await page.evaluate(() => (window as unknown as { __improvedbroccoliFake: { failNext(name: string): void } }).__improvedbroccoliFake.failNext('tradingLock.unlock'));
      await lockBand(page, 'LOCKED').click();
      await confirmYes(page).click();
      await expect(page.getByText("Trading is still locked: the unlock couldn't be saved, or improvedbroccoli is quitting.")).toBeVisible();
      await lockBand(page, 'LOCKED').click();
      await confirmYes(page).click();
      await expect(lockBand(page, 'UNLOCKED')).toBeVisible();
      expect(await desk.bridgeCalls()).toEqual(['tradingLock.lock', 'tradingLock.unlock', 'tradingLock.unlock']);
    });
  });

  test('a bridge without a trading lock shows LOCK STATUS UNKNOWN', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();
    await expect(lockBand(page, 'LOCK STATUS UNKNOWN')).toBeVisible();
  });
});

// The production orders marker ----------------------------------------------------------------------------------------------------

test.describe('the production orders marker', () => {
  test.describe('in production, on', () => {
    test.use({ deskOptions: { environment: 'production', productionOrders: { on: true, saving: false } } });

    test('says ON, and OFF when main turns the setting off', async ({ page, desk }) => {
      await page.goto('/');
      await desk.flush();
      await expect(productionBand(page, 'ON')).toHaveText('PRODUCTION ORDERS ON');

      await desk.setProductionOrders({ on: false, saving: false });
      await expect(productionBand(page, 'OFF')).toHaveText('PRODUCTION ORDERS OFF');
      await expect(productionBand(page, 'ON')).toHaveCount(0);
    });
  });

  test.describe('in production, off', () => {
    test.use({ deskOptions: { environment: 'production', productionOrders: { on: false, saving: false } } });

    test('says PRODUCTION ORDERS OFF, and ON when main turns the setting on', async ({ page, desk }) => {
      await page.goto('/');
      await desk.flush();
      await expect(productionBand(page, 'OFF')).toHaveText('PRODUCTION ORDERS OFF');

      await desk.setProductionOrders({ on: true, saving: false });
      await expect(productionBand(page, 'ON')).toHaveText('PRODUCTION ORDERS ON');
    });

    test('turning on asks first (Cancel changes nothing, Turn production orders on turns it on); a click on ON turns it off at once', async ({ page, desk }) => {
      await page.goto('/');
      await desk.flush();
      await productionBand(page, 'OFF').click();
      await expect(confirmBox(page)).toContainText('Turn production orders on?');
      await cancel(page).click();
      await expect(confirmBox(page)).toHaveCount(0);
      expect(await desk.bridgeCalls()).toEqual([]);

      await productionBand(page, 'OFF').click();
      await confirmYes(page).click();
      await expect(productionBand(page, 'ON')).toBeVisible();
      await productionBand(page, 'ON').click();
      await expect(productionBand(page, 'OFF')).toBeVisible();
      expect(await desk.bridgeCalls()).toEqual(['productionOrders.turnOn', 'productionOrders.turnOff']);
    });
  });

  test.describe('in production with no setting in the bridge', () => {
    test.use({ deskOptions: { environment: 'production' } });

    test('says PRODUCTION ORDERS OFF (it fails closed)', async ({ page, desk }) => {
      await page.goto('/');
      await desk.flush();
      await expect(productionBand(page, 'OFF')).toHaveText('PRODUCTION ORDERS OFF');
    });
  });

  test.describe('in production with a setting in the bridge whose state is unknown', () => {
    test.use({ deskOptions: { environment: 'production', productionOrders: 'unknown' } });

    test('says PRODUCTION ORDERS OFF while it is unknown, and follows main once it answers', async ({ page, desk }) => {
      await page.goto('/');
      await desk.flush();
      await expect(productionBand(page, 'OFF')).toHaveText('PRODUCTION ORDERS OFF');
      await expect(productionBand(page, 'ON')).toHaveCount(0);

      await desk.setProductionOrders({ on: true, saving: false });
      await expect(productionBand(page, 'ON')).toHaveText('PRODUCTION ORDERS ON');
    });
  });

  test.describe('in a simulated run', () => {
    test.use({ deskOptions: { environment: 'production', synthetic: true, productionOrders: { on: true, saving: false } } });

    test('says ON (SIMULATED), so it is not read as real', async ({ page, desk }) => {
      await page.goto('/');
      await desk.flush();
      await expect(productionBand(page, 'ON (SIMULATED)')).toHaveText('PRODUCTION ORDERS ON (SIMULATED)');

      await desk.setProductionOrders({ on: false, saving: false });
      await expect(productionBand(page, 'OFF')).toHaveText('PRODUCTION ORDERS OFF');
    });
  });

});

// The pause marker ----------------------------------------------------------------------------------------------------------------

test.describe('the pause marker', () => {
  test.describe('an exchange pause', () => {
    test.use({ deskOptions: { pause: 'exchange' } });

    test('says EXCHANGE PAUSED, and nothing once Kalshi is out of it', async ({ page, desk }) => {
      await page.goto('/');
      await desk.flush();
      await expect(pauseBand(page, 'EXCHANGE PAUSED')).toHaveText('EXCHANGE PAUSED');

      await desk.setPause('none');
      await expect(anyPauseBand(page)).toHaveCount(0);
    });
  });

  test.describe('a trading pause', () => {
    test.use({ deskOptions: { pause: 'trading' } });

    test('says TRADING PAUSED, and the exchange pause replaces it when it comes', async ({ page, desk }) => {
      await page.goto('/');
      await desk.flush();
      await expect(pauseBand(page, 'TRADING PAUSED')).toHaveText('TRADING PAUSED');

      await desk.setPause('exchange');
      await expect(pauseBand(page, 'EXCHANGE PAUSED')).toBeVisible();
      await expect(pauseBand(page, 'TRADING PAUSED')).toHaveCount(0);
    });
  });

  test.describe('no pause', () => {
    test.use({ deskOptions: { pause: 'none' } });

    test('shows no marker, and TRADING PAUSED when a pause starts', async ({ page, desk }) => {
      await page.goto('/');
      await desk.flush();
      await expect(anyPauseBand(page)).toHaveCount(0);

      await desk.setPause('trading');
      await expect(pauseBand(page, 'TRADING PAUSED')).toBeVisible();
    });

    test("a status that can't be read ('unknown') clears a pause and shows nothing", async ({ page, desk }) => {
      await page.goto('/');
      await desk.flush();
      await desk.setPause('trading');
      await expect(pauseBand(page, 'TRADING PAUSED')).toBeVisible();

      await desk.setPause('unknown');
      await expect(anyPauseBand(page)).toHaveCount(0);
    });
  });

  test('a bridge without a pause status shows nothing', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();
    await expect(page.getByRole('status', { name: /^Keys: / })).toBeVisible();
    await expect(anyPauseBand(page)).toHaveCount(0);
  });
});

// The order groups marker (Kenning's decision 62) ---------------------------------------------------------------------------------------------

test.describe('the order groups marker', () => {
  test.use({
    deskOptions: {
      orderGroups: {
        shards: [
          { exchangeIndex: 0, state: 'tripped' },
          { exchangeIndex: 2, state: 'live' },
          { exchangeIndex: 3, state: 'checking' },
        ],
      },
    },
  });

  test('shows each shard group, and follows a change', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();
    await expect(page.getByTestId('order-group-0')).toHaveAttribute('data-state', 'tripped');
    await expect(page.getByTestId('order-group-2')).toHaveAttribute('data-state', 'live');
    await expect(page.getByTestId('order-group-3')).toHaveAttribute('data-state', 'checking');

    await desk.setOrderGroups({
      shards: [
        { exchangeIndex: 0, state: 'live' },
        { exchangeIndex: 2, state: 'live' },
        { exchangeIndex: 3, state: 'checking' },
      ],
    });
    await expect(page.getByTestId('order-group-0')).toHaveAttribute('data-state', 'live');
    await expect(page.getByTestId('order-group-3')).toHaveAttribute('data-state', 'checking');
  });
});
