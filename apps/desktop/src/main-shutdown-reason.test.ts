// Main's quit tells the core why it is quitting (step 9d-ii, KaDesk's decision 45 point 6, the re-check's finding): the core waits for the kill switch's
// sweep only for the owner's own quit. The coordinator's own tests (shutdown.test.ts) check what it hands `askCore` and `tellCoreSessionEnd`;
// these read main.ts's source to pin that main passes the reason on to the core and wires the session end's second message, since a
// dropped `reason` would make every unit test pass while the core never waited.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const MAIN = readFileSync(new URL('./main.ts', import.meta.url), 'utf-8').replace(/\r\n/g, '\n');

describe("main's quit tells the core its reason", () => {
  it('builds the coordinator once, with askCore taking the reason', () => {
    expect(MAIN.match(/new ShutdownCoordinator\(/g)).toHaveLength(1);
    expect(MAIN).toMatch(/askCore: \(reason\) =>/);
  });

  it("sends the core the reason it was handed, and nothing else sends a plain 'shutdown'", () => {
    expect(MAIN.match(/supervisor\.send\(\{ type: 'shutdown', reason \}\)/g)).toHaveLength(1);
    expect(MAIN).not.toMatch(/send\(\{ type: 'shutdown' \}\)/);
  });

  it("wires the session end's second message, sent only while a core runs", () => {
    expect(MAIN).toMatch(
      /tellCoreSessionEnd: \(\) => \{\n\s+if \(supervisor\.current\) supervisor\.send\(\{ type: 'shutdown', reason: 'session-end' \}\);\n\s+\}/,
    );
  });

  it("starts the owner's quit as 'user' and a session end as 'session-end'", () => {
    expect(MAIN).toMatch(/beginShutdown\('user'\)/);
    expect(MAIN).toMatch(/beginShutdown\('session-end'\)/);
  });
});
