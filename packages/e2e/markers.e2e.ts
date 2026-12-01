/**
 * The status markers at the bottom of the window (docs/stopping.md, "The status markers"; KaDesk's decision 62 point 4): the kill switch (its
 * STOPPING chip, its press and its notes; decisions 41 and 43), the trading lock and the pause marker. Each is a chip with role "status" and an
 * aria-label, except the lock chip, which is a button that sets it (Kenning's decision 55); the kill switch's notes are plain text beside its
 * button. Synthetic states only.
 * The fake desk runs a press of the kill switch by itself, as main does: a press main takes (the button with `killSwitchPress` true,
 * `desk.pressKillSwitch()` as the tray or the hotkey, `desk.tripOrderGroup()` as an order group's trip) walks the state through its steps
 * (waiting for the triggers, the cancels, then the resets) to not stopping, with what it did (`done`). `killSwitchHoldAt` and
 * `desk.holdKillSwitchAt` hold a press at a step, so the STOPPING chip stays to be looked at, and `desk.releaseKillSwitch()` lets it end.
 * `desk.setKillSwitch` sets the state directly, as a broadcast of main's would.
 */
import type { Page } from '@playwright/test';
import type { FakeDesk } from '@improvedbroccoli/fake-core';
import type { KillSwitchState } from '@improvedbroccoli/protocol';
import { expect, tabPart, test } from './fixtures';
import { openSingleMarket, ticketOf } from './trade-setup';

const NOT_STOPPING: KillSwitchState = { stopping: false };

const killChip = (page: Page, text: string) => page.getByRole('status', { name: `Kill switch: ${text}`, exact: true });
const anyKillChip = (page: Page) => page.getByRole('status', { name: /^Kill switch: / });
const killButton = (page: Page) => page.getByRole('button', { name: 'KILL SWITCH', exact: true });
// The lock chip is a button whose label is its state, then what a click does ("Trading lock: LOCKED. Click to unlock trading.").
const chip = (page: Page, label: string, text: string) =>
  page.getByRole('button', { name: new RegExp(`^${label}: ${text.replace(/[()]/g, '\\$&')}(\\.|$)`) });
const lockBand = (page: Page, text: string) => chip(page, 'Trading lock', text);
const confirmBox = (page: Page) => page.getByTestId('confirm-dialog-box');
const confirmYes = (page: Page) => page.getByTestId('confirm-ok');
const cancel = (page: Page) => page.getByRole('button', { name: 'Cancel', exact: true });
const pauseBand = (page: Page, text: string) => page.getByRole('status', { name: `Pause: ${text}`, exact: true });
const anyPauseBand = (page: Page) => page.getByRole('status', { name: /^Pause: / });
const alertsButton = (page: Page) => page.getByTestId('page-toolbar').getByRole('button', { name: /^alerts \d+$/ });
const historyList = (page: Page) => page.getByRole('region', { name: 'Alert history' }).getByRole('listitem');

/** The kill switch's own group at the status line's far right: the KILL SWITCH button and its notes and warnings. Other alerts on the page are not its. */
const killBar = (page: Page) => killButton(page).locator('..');
/** The page's promise chains (a press, then its refresh) are microtasks: a timer's round trip inside the page means they have run. */
const settle = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));

const DIDNT_ACCEPT = "Main didn't accept the kill switch. Use the tray or the hotkey Ctrl+Alt+Shift+J.";
const DIDNT_ACCEPT_NO_HOTKEY = "Main didn't accept the kill switch. Use the tray.";

/** The STOPPING chip's tooltip at each step of a press. */
const REFUSED = 'New orders, closes included, are refused until it ends.';
const WAITING = {
  triggers: `Waiting for Kalshi to confirm the order groups' triggers. ${REFUSED}`,
  cancels: `Cancelling improvedbroccoli's resting orders. ${REFUSED}`,
  resets: `Waiting for Kalshi to confirm the order groups' resets. ${REFUSED}`,
} as const;

/** What a press that ended did, with the desk's default three order groups. */
const DID = "improvedbroccoli's resting orders cancelled; 3 order groups reset";
const TRIP_ALERT = 'An order group tripped: improvedbroccoli cancelled its resting orders and reset the groups';
const WHILE_CLOSED_ALERT = 'Fills while improvedbroccoli was closed may have tripped an order group: improvedbroccoli cancelled its resting orders and reset the groups';

/** When the desk's last press ended, as the page shows it: local HH:MM (the browser runs on this PC's clock and zone). */
function doneAt(desk: FakeDesk): string {
  const done = desk.killSwitchState()?.done;
  if (done === undefined) throw new Error('no press of the kill switch has ended');
  const d = new Date(done.atMs);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Nothing of the latch is left on the page: no LATCHED band, no latch status, no Re-arm. */
async function noLatch(page: Page): Promise<void> {
  await expect(page.getByText(/LATCHED|LATCH STATUS/)).toHaveCount(0);
  await expect(page.getByText(/Re-arm/i)).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Re-arm/i })).toHaveCount(0);
}

// The kill switch ---------------------------------------------------------------------------------------------------------------------

test.describe('the kill switch, no press under way', () => {
  test.use({ deskOptions: { killSwitch: NOT_STOPPING } });

  test('the KILL SWITCH button is there, with no chip and no note, and no LATCHED band or Re-arm anywhere', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();

    await expect(killButton(page)).toBeVisible();
    await expect(anyKillChip(page)).toHaveCount(0);
    await expect(page.getByText(/^Kill switch at /)).toHaveCount(0);
    await noLatch(page);
  });

  test('a hotkey main could not register is warned about, beside the button', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();
    const warning = 'The kill switch hotkey Ctrl+Alt+Shift+J is unavailable: another program holds it. Use the KILL SWITCH button or the tray.';
    await expect(page.getByText(warning)).toHaveCount(0);

    await desk.setKillSwitch({ ...NOT_STOPPING, hotkey: 'unavailable' });
    await expect(page.getByRole('alert').filter({ hasText: warning })).toBeVisible();

    await desk.setKillSwitch({ ...NOT_STOPPING, hotkey: 'registered' });
    await expect(page.getByText(warning)).toHaveCount(0);
  });
});

test.describe('a press main takes, held at each step', () => {
  test.use({ deskOptions: { killSwitch: NOT_STOPPING, killSwitchPress: true, killSwitchHoldAt: 'triggers' } });

  test('STOPPING says what the press waits for at each step; when it ends the chip goes and the note says what it did', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();
    expect(await desk.bridgeCalls()).not.toContain('killSwitch.press');

    await killButton(page).click();
    await expect.poll(() => desk.bridgeCalls()).toContain('killSwitch.press');
    await expect(killChip(page, 'STOPPING')).toHaveAttribute('title', WAITING.triggers);
    // Main took it: no refusal.
    await settle(page);
    await expect(killBar(page).getByRole('alert')).toHaveCount(0);

    desk.holdKillSwitchAt('cancels');
    await expect(killChip(page, 'STOPPING')).toHaveAttribute('title', WAITING.cancels);
    desk.holdKillSwitchAt('resets');
    await expect(killChip(page, 'STOPPING')).toHaveAttribute('title', WAITING.resets);

    await desk.releaseKillSwitch();
    await expect(anyKillChip(page)).toHaveCount(0);
    await expect(killBar(page).getByText(`Kill switch at ${doneAt(desk)}: ${DID}`)).toBeVisible();
    // The owner's press is no trip: no alert. Nothing to re-arm: the button is there for the next press.
    await expect(alertsButton(page)).toHaveText('alerts 0');
    await expect(killButton(page)).toBeEnabled();
    await noLatch(page);
  });

  test('trading goes on: the button presses again with no re-arm, and the note follows the last press', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();
    await killButton(page).click();
    await expect(killChip(page, 'STOPPING')).toBeVisible();
    await desk.releaseKillSwitch();
    await expect(killBar(page).getByText(/^Kill switch at /)).toBeVisible();

    // A second press: STOPPING again, and no note while it runs.
    desk.holdKillSwitchAt('triggers');
    await killButton(page).click();
    await expect(killChip(page, 'STOPPING')).toHaveAttribute('title', WAITING.triggers);
    await expect(page.getByText(/^Kill switch at /)).toHaveCount(0);
    expect((await desk.bridgeCalls()).filter((c) => c === 'killSwitch.press')).toHaveLength(2);

    await desk.releaseKillSwitch();
    await expect(anyKillChip(page)).toHaveCount(0);
    await expect(killBar(page).getByText(`Kill switch at ${doneAt(desk)}: ${DID}`)).toBeVisible();
  });

  test('a press from the tray or the hotkey shows the same STOPPING and note in the window', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();

    await desk.pressKillSwitch();
    await expect(killChip(page, 'STOPPING')).toHaveAttribute('title', WAITING.triggers);
    await desk.releaseKillSwitch();
    await expect(anyKillChip(page)).toHaveCount(0);
    await expect(killBar(page).getByText(`Kill switch at ${doneAt(desk)}: ${DID}`)).toBeVisible();
    // Not this window's button: it asked main nothing.
    expect(await desk.bridgeCalls()).not.toContain('killSwitch.press');
  });
});

test.describe('a press main takes, left to run', () => {
  test.use({ deskOptions: { killSwitch: NOT_STOPPING, killSwitchPress: true } });

  test('ends by itself: the chip goes and the note says what it did', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();

    await killButton(page).click();
    await expect.poll(() => desk.killSwitchState()?.done).toBeDefined();
    await expect(killBar(page).getByText(`Kill switch at ${doneAt(desk)}: ${DID}`)).toBeVisible();
    await expect(anyKillChip(page)).toHaveCount(0);
    await expect(killBar(page).getByRole('alert')).toHaveCount(0);
  });
});

// What a press does (decision 43), as the owner sees it: the caps' lift ends, a Send is refused while STOPPING shows, and improvedbroccoli's
// resting order is cancelled. One made-up market, a YES bid of 42¢ and an ask of 46¢: a 1-contract YES buy at the bid rests.
test.describe('a press main takes, with the caps lifted and an order resting', () => {
  const TICKER = 'KXFAKEK-26DEC01-T50';
  const EVENT = 'KXFAKEK-26DEC01';
  const STOPPING_REFUSAL = 'Not placed: the kill switch is stopping: no new order goes until its press ends (a few seconds).';
  test.use({
    deskOptions: { killSwitch: NOT_STOPPING, killSwitchPress: true, killSwitchHoldAt: 'cancels', capsLift: { liftedUntil: Date.now() + 2 * 60 * 60 * 1000 } },
  });

  test('ends the caps\' lift and refuses a Send while STOPPING shows; when it ends, the resting order is cancelled', async ({ page, desk }) => {
    const capsChip = (text: string) => page.getByRole('button', { name: new RegExp(`^Caps${text}`) });
    await openSingleMarket(page, desk, TICKER, { yesBid: 4200, yesAsk: 4600, last: 4400 });
    const ticket = ticketOf(page, EVENT);
    await expect(ticket.getByRole('group', { name: 'Market position and orders' }).getByText('Position: flat')).toBeVisible();
    await expect(capsChip(' lifted until ')).toHaveText(/^CAPS LIFTED until /);

    // One order of improvedbroccoli's resting: a Send at the bid.
    const send = ticket.getByRole('button', { name: 'Send', exact: true });
    await expect(ticket.getByText('Cost: up to $0.42 for 1 contract')).toBeVisible();
    await expect(send).toBeEnabled();
    await send.click();
    const orders = ticket.getByRole('list', { name: "improvedbroccoli's orders in this market" });
    await expect(orders.getByRole('listitem')).toHaveCount(1);
    await expect(orders.getByText('Buy YES 1 @ 42¢ · accepted')).toBeVisible();

    // The press, held while it cancels: STOPPING shows, and the caps hold again (CAPS, with no lift offered during the press).
    await killButton(page).click();
    await expect(killChip(page, 'STOPPING')).toHaveAttribute('title', WAITING.cancels);
    await expect(capsChip(' lifted')).toHaveCount(0);
    await expect(capsChip(': holding')).toHaveText('CAPS');
    await expect(capsChip(': holding')).toBeDisabled();

    // A Send now is refused with the stopping words, and no order is added.
    await expect(send).toBeEnabled();
    await send.click();
    await expect(ticket.getByText(STOPPING_REFUSAL)).toBeVisible();
    await expect(orders.getByRole('listitem')).toHaveCount(1);

    // The press ends: the chip goes, the note says what it did, and the order no longer rests: ended today, cancelled by improvedbroccoli.
    await desk.releaseKillSwitch();
    await expect(anyKillChip(page)).toHaveCount(0);
    await expect(killBar(page).getByText(`Kill switch at ${doneAt(desk)}: ${DID}`)).toBeVisible();
    await expect(ticket.getByText("None of improvedbroccoli's orders rest in this market.")).toBeVisible();
    await expect(orders).toHaveCount(0);
    const thisEvent = tabPart(page, EVENT, 'event');
    await expect(thisEvent.getByRole('group', { name: 'improvedbroccoli’s orders', exact: true })).toContainText('No open orders from improvedbroccoli.');
    const ended = thisEvent.getByRole('list', { name: 'Ended today', exact: true }).getByRole('listitem');
    await expect(ended).toHaveCount(1);
    await expect(ended).toContainText('Buy YES 42¢ × 1');
    await expect(ended).toContainText('Cancelled by improvedbroccoli');
    // The caps stay on after the press: the lift is not given back.
    await expect(capsChip(': holding')).toHaveText('CAPS');
  });
});

test.describe('a press main did not take', () => {
  test.use({ deskOptions: { killSwitch: NOT_STOPPING, killSwitchPress: false } });

  test('records killSwitch.press and says to use the tray or the hotkey', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();

    await killButton(page).click();
    await expect.poll(() => desk.bridgeCalls()).toContain('killSwitch.press');
    await expect(page.getByRole('alert').filter({ hasText: DIDNT_ACCEPT })).toBeVisible();
    // Nothing runs: no STOPPING chip.
    await settle(page);
    await expect(anyKillChip(page)).toHaveCount(0);
  });

  test('with the hotkey unavailable, the hotkey is not offered as a way out', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();
    await desk.setKillSwitch({ ...NOT_STOPPING, hotkey: 'unavailable' });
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

test.describe('no kill switch in the bridge', () => {
  test('the page says KILL SWITCH STATUS UNKNOWN, and a press says main cannot be reached', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();

    await expect(killChip(page, 'KILL SWITCH STATUS UNKNOWN')).toHaveAttribute('title', "This window can't get the kill switch's state from main.");
    await killButton(page).click();
    await expect(page.getByRole('alert').filter({ hasText: DIDNT_ACCEPT })).toBeVisible();
    // With no kill switch API there is nothing for the fake to record: the "asks main" side is shown where the API exists (below).
  });
});

test.describe('a kill switch in the bridge whose state is unknown', () => {
  test.describe('and a press main takes', () => {
    test.use({ deskOptions: { killSwitch: 'unknown', killSwitchPress: true, killSwitchHoldAt: 'triggers' } });

    test('the page says KILL SWITCH STATUS UNKNOWN; a press asks main, and the chip follows main\'s state', async ({ page, desk }) => {
      await page.goto('/');
      await desk.flush();
      await expect(killChip(page, 'KILL SWITCH STATUS UNKNOWN')).toBeVisible();
      expect(await desk.bridgeCalls()).not.toContain('killSwitch.press');

      await killButton(page).click();
      await expect.poll(() => desk.bridgeCalls()).toContain('killSwitch.press');
      // Main took it and says it is stopping: STOPPING replaces the unknown, with no refusal.
      await expect(killChip(page, 'STOPPING')).toHaveAttribute('title', WAITING.triggers);
      await expect(killChip(page, 'KILL SWITCH STATUS UNKNOWN')).toHaveCount(0);
      await expect(killBar(page).getByRole('alert')).toHaveCount(0);

      await desk.releaseKillSwitch();
      await expect(anyKillChip(page)).toHaveCount(0);
      await expect(killBar(page).getByText(`Kill switch at ${doneAt(desk)}: ${DID}`)).toBeVisible();
    });
  });

  test.describe('and a press main does not take', () => {
    test.use({ deskOptions: { killSwitch: 'unknown', killSwitchPress: false } });

    test('a press asks main and the refusal is said, with the chip still unknown', async ({ page, desk }) => {
      await page.goto('/');
      await desk.flush();
      await killButton(page).click();
      await expect.poll(() => desk.bridgeCalls()).toContain('killSwitch.press');
      await expect(killBar(page).getByRole('alert').filter({ hasText: DIDNT_ACCEPT })).toBeVisible();
      await expect(killChip(page, 'KILL SWITCH STATUS UNKNOWN')).toBeVisible();
    });
  });
});

// An order group's trip ---------------------------------------------------------------------------------------------------------------

test.describe("an order group's trip", () => {
  test.use({ deskOptions: { killSwitch: NOT_STOPPING, killSwitchHoldAt: 'triggers' } });

  test('raises its alert and runs a press: STOPPING while it runs, then the note says the trip began it', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();
    await expect(alertsButton(page)).toHaveText('alerts 0');

    await desk.tripOrderGroup();
    await expect(killChip(page, 'STOPPING')).toHaveAttribute('title', WAITING.triggers);
    await expect(alertsButton(page)).toHaveText('alerts 1');
    await alertsButton(page).click();
    await expect(historyList(page)).toHaveCount(1);
    await expect(historyList(page).first()).toContainText(TRIP_ALERT);

    // The press's end raises nothing more.
    await desk.releaseKillSwitch();
    await expect(anyKillChip(page)).toHaveCount(0);
    await expect(killBar(page).getByText(`An order group tripped at ${doneAt(desk)}: ${DID}`)).toBeVisible();
    await expect(historyList(page)).toHaveCount(1);
    await noLatch(page);
  });

  test('a trip found at start-up (fills while improvedbroccoli was closed) says so, in the alert and the note', async ({ page, desk }) => {
    await page.goto('/');
    await desk.flush();

    await desk.tripOrderGroup('while-closed');
    await expect(killChip(page, 'STOPPING')).toBeVisible();
    await expect(alertsButton(page)).toHaveText('alerts 1');
    await alertsButton(page).click();
    await expect(historyList(page).first()).toContainText(WHILE_CLOSED_ALERT);

    await desk.releaseKillSwitch();
    await expect(anyKillChip(page)).toHaveCount(0);
    await expect(
      killBar(page).getByText(`Fills while improvedbroccoli was closed may have tripped an order group; at ${doneAt(desk)}: ${DID}`),
    ).toBeVisible();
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
