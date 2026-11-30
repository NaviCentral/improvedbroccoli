/**
 * Keys for the replay tests (test support, not shipped): a read key and a trading key made fresh at run time, in the shape of the core's
 * `keys` message (`{ type: 'keys'; read; trading }`, each `{ keyId, pem }`): Ed25519, PKCS#8 PEM, the algorithm core-control.test.ts
 * uses. Never committed, never real; the key IDs are made-up UUID-shaped strings.
 */
import { generateKeyPairSync } from 'node:crypto';

export interface TestKey {
  keyId: string;
  pem: string;
}

export interface TestKeys {
  read: TestKey;
  trading: TestKey;
}

const pem = (): string => generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

export function testKeys(): TestKeys {
  return {
    read: { keyId: 'a1b2c3d4-0000-4000-8000-0000000000a1', pem: pem() },
    trading: { keyId: 'a1b2c3d4-0000-4000-8000-0000000000b2', pem: pem() },
  };
}
