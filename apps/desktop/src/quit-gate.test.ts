import { describe, expect, it, vi } from 'vitest';
import {
  createQuitGate,
  QUIT_BOX,
  QUIT_BOX_DETAIL,
  QUIT_BOX_FAILED_LOG,
  QUIT_BOX_MESSAGE,
  QUIT_BOX_PERPS,
  QUIT_BOX_PERPS_DETAIL,
  QUIT_BOX_PERPS_MESSAGE,
  QUIT_BOX_TITLE,
  QUIT_START_FAILED_LOG,
  type QuitBoxOptions,
  type QuitGateDeps,
} from './quit-gate';

/** A gate over fakes; `box` answers the native box when the test says so. */
function setup(over: Partial<QuitGateDeps> = {}) {
  const state = { setup: true, sessionEnding: false, started: false, flushing: false };
  let answer: ((response: number) => void) | undefined;
  let fail: ((e: Error) => void) | undefined;
  const showBox = vi.fn(
    (_o: QuitBoxOptions) =>
      new Promise<number>((resolve, reject) => {
        answer = resolve;
        fail = reject;
      }),
  );
  const startQuit = vi.fn();
  const log = vi.fn();
  const gate = createQuitGate({
    setupInProgress: () => state.setup,
    showBox,
    sessionEnding: () => state.sessionEnding,
    started: () => state.started,
    flushing: () => state.flushing,
    startQuit,
    log,
    ...over,
  });
  return { gate, state, showBox, startQuit, log, answer: (r: number) => answer!(r), fail: (e: Error) => fail!(e) };
}

const settle = () => new Promise<void>((r) => setTimeout(r, 0));

describe('the native box', () => {
  it('says exactly this, and defaults to staying', () => {
    expect(QUIT_BOX_TITLE).toBe('improvedbroccoli');
    expect(QUIT_BOX_MESSAGE).toBe('improvedbroccoli is creating your keys.');
    expect(QUIT_BOX_DETAIL).toBe(
      "Quitting now may leave unused keys on your Kalshi account, which you would delete on Kalshi's API keys page. Quit anyway?",
    );
    expect(QUIT_BOX).toEqual({
      type: 'warning',
      title: 'improvedbroccoli',
      message: 'improvedbroccoli is creating your keys.',
      detail: QUIT_BOX_DETAIL,
      buttons: ['Keep waiting', 'Quit anyway'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
  });

  it('is what the gate shows', async () => {
    const t = setup();
    t.gate.requestUserQuit();
    expect(t.showBox).toHaveBeenCalledOnce();
    expect(t.showBox.mock.calls[0]![0]).toEqual(QUIT_BOX);
  });

  it('during the key setup, as the key service names it, is the key setup box', () => {
    const t = setup({ runningAction: () => 'key-setup' });
    t.gate.requestUserQuit();
    expect(t.showBox.mock.calls[0]![0]).toEqual(QUIT_BOX);
  });

  it('during the perps subaccount action (decision 50), says exactly this, with the same buttons and default', () => {
    expect(QUIT_BOX_PERPS_MESSAGE).toBe('improvedbroccoli is making your perps subaccount.');
    expect(QUIT_BOX_PERPS_DETAIL).toBe(
      "Quitting now may leave a perps subaccount made on Kalshi with its number not saved here (it would hold no cash), and the full-access key on Kalshi, which you would delete on Kalshi's API keys page. Quit anyway?",
    );
    expect(QUIT_BOX_PERPS).toEqual({
      type: 'warning',
      title: 'improvedbroccoli',
      message: QUIT_BOX_PERPS_MESSAGE,
      detail: QUIT_BOX_PERPS_DETAIL,
      buttons: ['Keep waiting', 'Quit anyway'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    const t = setup({ runningAction: () => 'perps-subaccount' });
    t.gate.requestUserQuit();
    expect(t.showBox).toHaveBeenCalledOnce();
    expect(t.showBox.mock.calls[0]![0]).toEqual(QUIT_BOX_PERPS);
  });

  it('is the key setup box when the action is not known (none named, or the question throws)', () => {
    for (const runningAction of [() => null, () => { throw new Error('gone'); }] as const) {
      const t = setup({ runningAction });
      t.gate.requestUserQuit();
      expect(t.showBox.mock.calls[0]![0]).toEqual(QUIT_BOX);
      expect(t.log).not.toHaveBeenCalled();
    }
  });

  it('"Quit anyway" in the perps subaccount box goes on with the quit', async () => {
    const t = setup({ runningAction: () => 'perps-subaccount' });
    t.gate.requestUserQuit();
    t.answer(1);
    await settle();
    expect(t.startQuit).toHaveBeenCalledOnce();
  });
});

describe('a quit while no setup runs', () => {
  it('goes on at once, with no box', () => {
    const t = setup();
    t.state.setup = false;
    t.gate.requestUserQuit();
    expect(t.startQuit).toHaveBeenCalledOnce();
    expect(t.showBox).not.toHaveBeenCalled();
  });

  it('may go on, for the environment switch, with no box', async () => {
    const t = setup();
    t.state.setup = false;
    expect(await t.gate.mayQuitDuringSetup()).toBe(true);
    expect(t.showBox).not.toHaveBeenCalled();
  });
});

describe('a quit while a setup runs', () => {
  it('asks first and does not quit until the answer', async () => {
    const t = setup();
    t.gate.requestUserQuit();
    await settle();
    expect(t.showBox).toHaveBeenCalledOnce();
    expect(t.startQuit).not.toHaveBeenCalled();
  });

  it('"Quit anyway" goes on with the quit', async () => {
    const t = setup();
    t.gate.requestUserQuit();
    t.answer(1);
    await settle();
    expect(t.startQuit).toHaveBeenCalledOnce();
  });

  it('"Keep waiting" changes nothing', async () => {
    const t = setup();
    t.gate.requestUserQuit();
    t.answer(0);
    await settle();
    expect(t.startQuit).not.toHaveBeenCalled();
    expect(t.log).not.toHaveBeenCalled();
  });

  it('shows one box at a time, and asks again after the box is answered', async () => {
    const t = setup();
    t.gate.requestUserQuit();
    t.gate.requestUserQuit();
    t.gate.requestUserQuit();
    expect(t.showBox).toHaveBeenCalledOnce();
    expect(await Promise.race([t.gate.mayQuitDuringSetup(), settle().then(() => 'pending')])).toBe(false); // a second ask while one box is open
    t.answer(0);
    await settle();
    t.gate.requestUserQuit();
    expect(t.showBox).toHaveBeenCalledTimes(2);
  });

  it('a box that cannot be shown means quit, with one fixed log line', async () => {
    const t = setup();
    t.gate.requestUserQuit();
    t.fail(new Error('secret detail'));
    await settle();
    expect(t.startQuit).toHaveBeenCalledOnce();
    expect(t.log.mock.calls).toEqual([[QUIT_BOX_FAILED_LOG]]);
    expect(QUIT_BOX_FAILED_LOG).toBe('could not ask about the key setup; quitting');
  });

  it('a box that throws synchronously means quit too', async () => {
    const t = setup({
      showBox: () => {
        throw new Error('no dialog');
      },
    });
    t.gate.requestUserQuit();
    await settle();
    expect(t.startQuit).toHaveBeenCalledOnce();
    expect(t.log).toHaveBeenCalledWith(QUIT_BOX_FAILED_LOG);
  });
});

describe('a setup that finishes while the box is open', () => {
  it('"Keep waiting" still quits: the owner was quitting and nothing can be left behind', async () => {
    const t = setup();
    t.gate.requestUserQuit();
    t.state.setup = false; // the setup finishes while the box is open
    t.answer(0);
    await settle();
    expect(t.startQuit).toHaveBeenCalledOnce();
  });

  it('a second quit asked while the box is open waits for its answer, even after the setup has finished', async () => {
    const t = setup();
    t.gate.requestUserQuit();
    t.state.setup = false; // the setup finishes while the box is open
    t.gate.requestUserQuit(); // the owner closes the window again
    await settle();
    expect(t.startQuit).not.toHaveBeenCalled(); // nothing quits behind the open box
    expect(t.showBox).toHaveBeenCalledOnce();
    t.answer(0);
    await settle();
    expect(t.startQuit).toHaveBeenCalledOnce();
  });

  it('"Quit anyway" quits too', async () => {
    const t = setup();
    t.gate.requestUserQuit();
    t.state.setup = false;
    t.answer(1);
    await settle();
    expect(t.startQuit).toHaveBeenCalledOnce();
  });

  it('"Keep waiting" with the setup still running changes nothing', async () => {
    const t = setup();
    t.gate.requestUserQuit();
    t.answer(0);
    await settle();
    expect(t.startQuit).not.toHaveBeenCalled();
  });
});

describe('a quit that cannot be started', () => {
  it('a startQuit that throws after the box is caught, with one fixed log line and no rejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const t = setup({
        startQuit: () => {
          throw new Error('secret detail');
        },
      });
      t.gate.requestUserQuit();
      t.answer(1);
      await settle();
      await settle();
      expect(t.log.mock.calls).toEqual([[QUIT_START_FAILED_LOG]]);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('a startQuit that throws with no setup running is caught too', () => {
    const t = setup({
      startQuit: () => {
        throw new Error('x');
      },
    });
    t.state.setup = false;
    expect(() => t.gate.requestUserQuit()).not.toThrow();
    expect(t.log.mock.calls).toEqual([[QUIT_START_FAILED_LOG]]);
    expect(QUIT_START_FAILED_LOG).toBe('could not start the quit');
  });
});

describe('a quit that is not the gate\'s to ask about', () => {
  it('a session end never asks and never quits through the gate', () => {
    const t = setup();
    t.state.sessionEnding = true;
    t.gate.requestUserQuit();
    expect(t.showBox).not.toHaveBeenCalled();
    expect(t.startQuit).not.toHaveBeenCalled();
  });

  it('a quit already started is not asked again', () => {
    const t = setup();
    t.state.started = true;
    t.gate.requestUserQuit();
    expect(t.showBox).not.toHaveBeenCalled();
    expect(t.startQuit).not.toHaveBeenCalled();
  });

  it('a quit already flushing is not asked again', () => {
    const t = setup();
    t.state.flushing = true;
    t.gate.requestUserQuit();
    expect(t.showBox).not.toHaveBeenCalled();
    expect(t.startQuit).not.toHaveBeenCalled();
  });
});

describe('the environment switch', () => {
  it('asks the same box, before anything is saved, and "Keep waiting" cancels it', async () => {
    const t = setup();
    const result = t.gate.mayQuitDuringSetup();
    expect(t.showBox).toHaveBeenCalledOnce();
    expect(t.showBox.mock.calls[0]![0]).toEqual(QUIT_BOX);
    t.answer(0);
    expect(await result).toBe(false);
    expect(t.startQuit).not.toHaveBeenCalled(); // the switch starts its own quit
  });

  it('"Quit anyway" lets it go on, and its later quit (startQuit directly) asks nothing more', async () => {
    const t = setup();
    const result = t.gate.mayQuitDuringSetup();
    t.answer(1);
    expect(await result).toBe(true);
    expect(t.showBox).toHaveBeenCalledOnce();
    expect(t.startQuit).not.toHaveBeenCalled(); // the gate only answers; the switch's quit does not come back through it
  });

  it('"Keep waiting" with the setup finished while its box was open goes on (the original intent), and never calls startQuit itself', async () => {
    const t = setup();
    const result = t.gate.mayQuitDuringSetup();
    t.state.setup = false; // the setup finishes while the switch's box is open
    t.answer(0);
    expect(await result).toBe(true);
    await settle();
    expect(t.showBox).toHaveBeenCalledOnce();
    expect(t.startQuit).not.toHaveBeenCalled(); // the switch starts its own quit
  });

  it('"Keep waiting" with the setup still running cancels it, and never calls startQuit', async () => {
    const t = setup();
    const result = t.gate.mayQuitDuringSetup();
    t.answer(0);
    expect(await result).toBe(false);
    await settle();
    expect(t.startQuit).not.toHaveBeenCalled();
  });

  it('is refused while another box is open', async () => {
    const t = setup();
    t.gate.requestUserQuit();
    expect(await t.gate.mayQuitDuringSetup()).toBe(false);
    expect(t.showBox).toHaveBeenCalledOnce();
  });

  it('goes on, logging the fixed line, when the box cannot be shown', async () => {
    const t = setup();
    const result = t.gate.mayQuitDuringSetup();
    t.fail(new Error('x'));
    expect(await result).toBe(true);
    expect(t.log.mock.calls).toEqual([[QUIT_BOX_FAILED_LOG]]);
  });
});
