"""Mutation checks for the key library (packages/kalshi-keys, decision 53: the one key improvedbroccoli holds; decision 29: the one-off key deleted), a guarded
path: each entry changes one thing, and the named tests must then fail.

Covers packages/kalshi-keys/src/key-store.ts (the read key's files: `read.enc`, `ids.enc`, `keys.json`, and the clean-up of a setup made before decision 53),
packages/kalshi-keys/src/bootstrap.ts (the setup: generate, verify, store, sweep, and the one-off key's deletion) and packages/kalshi-keys/src/capability.ts
(what the stored key allows). Tests: the library's key-store.test.ts, bootstrap.test.ts and small.test.ts, and the consumer's apps/desktop/src/key-service.test.ts
where its test on the real store is one that catches.
What the entries aim at:
- `cleanLegacy` ends as `failed`, touching nothing, when encryption is unavailable or `ids.enc` cannot be decrypted; rewrites `keys.json` and `ids.enc` in one
  transaction before any remove; says `none` when nothing legacy is there; keeps the read key's entry, with its known fields alone; removes `trading.enc` and
  `perps.json`, and the trading key's ID; never throws;
- `metadata()` reads past a `trading` entry, and says `unreadable` for a damaged file (never "no key"); `loadKeyIds` drops a trading key's ID;
- `saveKeys` writes the key, its ID and the metadata as one transaction, refuses while encryption is unavailable, and says `not-written`, `inconsistent` and
  `unavailable` (with fixed text) as the tests pin them;
- `remove()` passes on a failure to delete the key's own files, and only tries the legacy files;
- the setup asks Kalshi for `read` alone, verifies the new key with its own signature before anything is stored, takes the listing's word (not the request's)
  and refuses a key not listed, listed without `read`, or listed with a `write*` scope; deletes the one-off key only when `deleteSetupKey` is exactly true and
  only after the save, and reports it still there when Kalshi's listing says so; the sweep deletes old keys only after the owner's yes, never the one-off key,
  and never a key merely named like improvedbroccoli's;
- the capability is `read-only` only for a key with the `read` scope, and `unavailable` whenever the caller says so.

35 entries, one per rule whose failure would cost the most: a key left on Kalshi, a key or ID left on disk, a wider key than asked for, or a damaged file taken for
no key. One entry (`sweep: the one-off key is offered with the strays`) changes two passages with `sub`, since the rule is kept at two places and either alone
stops the change.

Left out on purpose: `readBlob`'s retries and re-encryption (behaviour the tests pin, but no money or key is lost when they go wrong: the next load tries again);
`preflight`; the parsing and signing (parse.ts, signed-request.ts, their own tests); the rollback's own best-effort branches, where a mutant mostly changes the
phrase shown; and a `cleanLegacy` that reads `keys.json` past a read error, which the same read error on `ids.enc` ends as `failed` anyway.
"""
import os, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # so `python -I` finds _mutlib beside it
from _mutlib import main, sub, NL

os.chdir(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
K = 'packages/kalshi-keys/src/key-store.ts'
B = 'packages/kalshi-keys/src/bootstrap.ts'
C = 'packages/kalshi-keys/src/capability.ts'
KT = 'packages/kalshi-keys/src/key-store.test.ts'
BT = 'packages/kalshi-keys/src/bootstrap.test.ts'
SM = 'packages/kalshi-keys/src/small.test.ts'
KS = 'apps/desktop/src/key-service.test.ts'

GROUPS = {
    'clean': "cleanLegacy fails whole when ids.enc cannot be looked at, rewrites before it removes, keeps the read key, removes the rest, and never throws",
    'metadata': "metadata() reads past a trading entry and never takes a damaged file for no key; loadKeyIds drops a trading ID",
    'save': "saveKeys writes the three files as one transaction, refuses without encryption, and names its errors as pinned",
    'remove': "remove() passes on a failure on the key's own files and tries the legacy files best-effort",
    'verify': "the setup asks for read alone and stores nothing before the new key, signed by itself, is listed with read and no write scope",
    'setup-key': "the one-off key goes only when asked with exactly true, only after the save, and a key still listed is reported",
    'sweep': "old keys go only after the owner's yes; never the one-off key, never a key merely named like improvedbroccoli's",
    'capability': "read-only only with the read scope; unavailable whenever the caller says so",
}

REWRITE_THEN_REMOVE = (
    "    if (rewrites.length > 0) {" + NL
    + "      try {" + NL
    + "        await this.files.writeAll(rewrites);" + NL
    + "      } catch {" + NL
    + "        return 'failed';" + NL
    + "      }" + NL
    + "    }" + NL
    + "    for (const name of removes) {" + NL
    + "      try {" + NL
    + "        await this.files.remove(name);" + NL
    + "      } catch {" + NL
    + "        failed = true;" + NL
    + "      }" + NL
    + "    }"
)
REMOVE_THEN_REWRITE = (
    "    for (const name of removes) {" + NL
    + "      try {" + NL
    + "        await this.files.remove(name);" + NL
    + "      } catch {" + NL
    + "        failed = true;" + NL
    + "      }" + NL
    + "    }" + NL
    + "    if (rewrites.length > 0) {" + NL
    + "      try {" + NL
    + "        await this.files.writeAll(rewrites);" + NL
    + "      } catch {" + NL
    + "        return 'failed';" + NL
    + "      }" + NL
    + "    }"
)
REMOVES_GUARDED = (
    "    for (const name of removes) {" + NL
    + "      try {" + NL
    + "        await this.files.remove(name);" + NL
    + "      } catch {" + NL
    + "        failed = true;" + NL
    + "      }" + NL
    + "    }"
)
IDS_FAILED_ENDS = "    } catch {" + NL + "      return 'failed';" + NL + "    }" + NL + NL + "    for (const name of LEGACY_FILES) {"
IDS_FAILED_GOES_ON = "    } catch {" + NL + "      failed = true;" + NL + "    }" + NL + NL + "    for (const name of LEGACY_FILES) {"
META_FROM_GUARD = "if (!entry || !READ_SCOPES.every((s) => entry.scopes.includes(s))) return null;"
META_OF_REQUEST = "{ scopes: READ_SCOPES, keyType: key.keyType ?? 'ed25519', createdAt, fingerprint: fingerprintOf(key.keyId) }"
VERIFY_START = "go('verifying');" + NL + "    let readSigner: Signer;"
STORE_UNVERIFIED = (
    "go('storing');" + NL
    + "    await store.saveKeys({ key: { keyId: readKey.keyId, pem: readKey.pem }, meta: { scopes: READ_SCOPES, keyType: readKey.keyType ?? 'ed25519', createdAt: now(), fingerprint: fingerprintOf(readKey.keyId) } });" + NL
    + "    " + VERIFY_START
)
DELETE_SETUP_KEY = "if (deleteSetupKey) await removeSetupKey(http, { signer: full, keyId: input.keyId }, { signer: readSigner, keyId: readKey.keyId });"

M = [
 # ---- cleanLegacy
 ('clean: encryption unavailable while ids.enc is there is read past, and the files are rewritten', K, "if (!(await this.box.available())) return 'failed';", "await this.box.available();", [KT]),
 ('clean: an ids.enc that cannot be decrypted only marks the clean-up failed, and the files are rewritten anyway', K, IDS_FAILED_ENDS, IDS_FAILED_GOES_ON, [KT]),
 ('clean: the legacy files are removed before keys.json and ids.enc are rewritten', K, REWRITE_THEN_REMOVE, REMOVE_THEN_REWRITE, [KT]),
 ("clean: 'removed' when nothing legacy was there", K, "return found ? 'removed' : 'none';", "return 'removed';", [KT, KS]),
 ("clean: the read key's entry is dropped from keys.json with the rest", K,
  "rewrites.push({ name: FILE.metadata, data: enc(JSON.stringify({ version: entries.version, read })) });",
  "rewrites.push({ name: FILE.metadata, data: enc(JSON.stringify({ version: entries.version })) });", [KT, KS]),
 ("clean: the read key's entry is rewritten as the file held it, a subaccount field included", K, "read = readMetaOf(entries);", "read = entries.read;", [KT]),
 ('clean: trading.enc stays', K, "const LEGACY_FILES = ['trading.enc', 'perps.json'] as const;", "const LEGACY_FILES = ['perps.json'] as const;", [KT, KS]),
 ('clean: perps.json stays', K, "const LEGACY_FILES = ['trading.enc', 'perps.json'] as const;", "const LEGACY_FILES = ['trading.enc'] as const;", [KT, KS]),
 ("clean: the trading key's ID is left in ids.enc", K,
  "else rewrites.push({ name: FILE.ids, data: await this.box.encrypt(JSON.stringify({ v: 1, read: parsed.read })) });",
  "else rewrites.push({ name: FILE.ids, data: raw });", [KT]),
 ('clean: a file that cannot be removed throws', K, REMOVES_GUARDED, "    for (const name of removes) await this.files.remove(name);", [KT]),
 # ---- metadata() and loadKeyIds()
 ('metadata: a trading entry in keys.json makes the file unreadable', K,
  "return { version: 1, read: readMetaOf(parsed as Record<string, unknown>) };",
  "if (Object.keys(parsed).some((k) => k !== 'version' && k !== 'read')) throw new Error('entry');" + NL + "      return { version: 1, read: readMetaOf(parsed as Record<string, unknown>) };", [KT]),
 ('metadata: a damaged keys.json is "no key"', K, "throw new KeyStoreError('unreadable', 'the key information file is damaged');", "return { version: 1, read: null };", [KT, KS]),
 ("metadata: loadKeyIds keeps a trading key's ID", K,
  "return { read: typeof parsed.read === 'string' ? parsed.read : null };",
  "return { read: typeof parsed.read === 'string' ? parsed.read : null, ...('trading' in parsed ? { trading: (parsed as { trading?: unknown }).trading } : {}) };", [KT]),
 # ---- saveKeys
 ('save: the key, its ID and the metadata are written in three transactions', K, "await this.files.writeAll(files);", "for (const f of files) await this.files.writeAll([f]);", [KT]),
 ('save: encryption unavailable is not checked before the write', K, "if (!(await this.box.available())) throw new KeyStoreError('unavailable', 'encryption is not available');", "await this.box.available();", [KT]),
 ("save: files that could not be written are said as 'inconsistent'", K, "throw new KeyStoreError('not-written', 'the key files could not be written');", "throw new KeyStoreError('inconsistent', 'the key files could not be written');", [KT, BT]),
 ("save: files that could not be restored are said as 'not-written'", K, "if (err instanceof FilesInconsistentError) throw new KeyStoreError('inconsistent', err.message);", "if (err instanceof FilesInconsistentError) throw new KeyStoreError('not-written', err.message);", [KT, BT]),
 ("save: an encryption that fails is passed on with the box's own error", K,
  "      } catch {" + NL + "        throw new KeyStoreError('unavailable', 'encryption failed');" + NL + "      }",
  "      } catch (err) {" + NL + "        throw err;" + NL + "      }", [KT, BT]),
 # ---- remove()
 ('remove: a legacy file that cannot be removed fails the remove', K, "for (const name of LEGACY_FILES) await this.files.remove(name).catch(() => undefined);", "for (const name of LEGACY_FILES) await this.files.remove(name);", [KT]),
 ("remove: a failure on the key's own files is swallowed", K, "for (const name of [FILE.read, FILE.ids, FILE.metadata]) await this.files.remove(name);", "for (const name of [FILE.read, FILE.ids, FILE.metadata]) await this.files.remove(name).catch(() => undefined);", [KT]),
 # ---- the setup: generate, verify, store
 ('verify: the read key is asked for with write too', B, "{ name: READ_NAME, key_type: 'ed25519', scopes: READ_SCOPES }", "{ name: READ_NAME, key_type: 'ed25519', scopes: ['read', 'write'] }", [BT]),
 ('verify: the key is stored before it is verified', B, VERIFY_START, STORE_UNVERIFIED, [BT]),
 ('verify: a listing without the new key is taken, with the metadata of the request', B, META_FROM_GUARD,
  "if (!entry) return " + META_OF_REQUEST + ";" + NL + "  if (!READ_SCOPES.every((s) => entry.scopes.includes(s))) return null;", [BT]),
 ('verify: a key listed without the read scope is taken', B, META_FROM_GUARD, "if (!entry) return null;", [BT]),
 ('verify: a key listed with a write scope is taken', B, "if (entry.scopes.some((s) => s.startsWith('write'))) return null;", "if (entry.scopes.length === 0) return null;", [BT]),
 ('verify: the listing is signed with the one-off key, not the new one', B,
  "parseApiKeys(await signedCall(http, { signer: readSigner, keyId: readKey.keyId, method: 'GET', path: '/api_keys' }))",
  "parseApiKeys(await asFull('GET', '/api_keys'))", [BT]),
 # ---- the one-off key (decision 29)
 ('setup-key: the one-off key is deleted before the new key is saved', B, "go('storing');", DELETE_SETUP_KEY + NL + "    go('storing');", [BT]),
 ('setup-key: anything but false deletes the one-off key', B, "const deleteSetupKey = input.deleteSetupKey === true;", "const deleteSetupKey = input.deleteSetupKey !== false;", [BT]),
 ("setup-key: a key the new key's listing still shows is reported deleted", B, "return !listed.keys.some((k) => k.apiKeyId === setup.keyId);", "return true;", [BT]),
 # ---- the sweep of old keys
 ('sweep: old keys are deleted when there is no way to ask', B, "agreed = deps.confirmDeleteOld ? await deps.confirmDeleteOld(old.length) : false;", "agreed = deps.confirmDeleteOld ? await deps.confirmDeleteOld(old.length) : true;", [BT]),
 ("sweep: the owner's answer is ignored", B, "agreed = deps.confirmDeleteOld ? await deps.confirmDeleteOld(old.length) : false;", "agreed = deps.confirmDeleteOld ? (await deps.confirmDeleteOld(old.length), true) : false;", [BT]),
 ('sweep: the one-off key is offered with the strays', B, None, sub(
  ("const strays = mine.keys.filter((k) => isImprovedbroccoliKey(k) && k.apiKeyId !== input.keyId).map((k) => k.apiKeyId);",
   "const strays = mine.keys.filter((k) => isImprovedbroccoliKey(k)).map((k) => k.apiKeyId);"),
  ("const newIds = new Set([readKey.keyId, input.keyId]);", "const newIds = new Set([readKey.keyId]);")), [BT]),
 ("sweep: a key merely named like improvedbroccoli's is offered", B,
  "const isImprovedbroccoliKey = (k: ApiKeyInfo): boolean => k.name === READ_NAME || k.name === LEGACY_TRADING_NAME;",
  "const isImprovedbroccoliKey = (k: ApiKeyInfo): boolean => k.name.startsWith('improvedbroccoli');", [BT]),
 # ---- capability
 ('capability: any stored key is read-only, whatever its scopes', C, "return meta.read?.scopes.includes('read') ? 'read-only' : 'public';", "return meta.read ? 'read-only' : 'public';", [SM]),
 ('capability: unavailable only when there is no key', C, "if (unavailable) return 'unavailable';", "if (unavailable && meta.read === null) return 'unavailable';", [SM]),
]

if __name__ == '__main__':
    main(M, groups=GROUPS)
