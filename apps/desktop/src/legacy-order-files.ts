/**
 * The order path's files from before decision 53 (the owner's answer of 2026-12-02 to the chart-first window's step 3b findings: "cut hard"
 * reaches the disk too). The app's own folder (`userData`) may still hold the files the order path wrote there: the kill switch's latch, the
 * order groups' file, the trading lock and the production-orders switch, one per environment and one per simulated run, and the `.tmp`
 * each wrote before renaming it over the file (left behind by a write that didn't finish). Nothing reads or writes them now; at
 * each start main deletes any that are there, as a best effort (a file that won't go stays, unused, and the next start tries again). It logs
 * one fixed line when something was removed and one when something could not be: never a path's contents.
 */
import { rm } from 'node:fs/promises';
import path from 'node:path';

const ENVIRONMENTS = ['production', 'demo'] as const;

const STORES = ['latch', 'order-groups', 'trading-lock'] as const;

/** Every name the order path gave its files in the app's folder (the latch, the order groups, the trading lock, the production-orders switch), each with its `.tmp`. */
export const LEGACY_ORDER_FILES: readonly string[] = [
  ...STORES.flatMap((store) => ENVIRONMENTS.flatMap((e) => [`${store}-${e}.json`, `${store}-synthetic-${e}.json`])),
  'production-orders.json',
  'production-orders-synthetic.json',
].flatMap((name) => [name, `${name}.tmp`]);

export const LEGACY_ORDER_FILES_REMOVED = 'the order files from before decision 53 are removed from this computer';
export const LEGACY_ORDER_FILES_FAILED = 'an order file from before decision 53 could not be removed; it is not used';

/** Removes one file; true when it was there and went, false when it wasn't there. Rejects when it is there and won't go. */
export type RemoveFile = (file: string) => Promise<boolean>;

/** Node's `rm`: a file that isn't there is no error. */
export const nodeRemoveFile: RemoveFile = async (file) => {
  try {
    await rm(file);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
};

/** Deletes every legacy order file in `dir`. Never rejects: one line when any went, one when any stayed. */
export async function removeLegacyOrderFiles(dir: string, remove: RemoveFile, log: (line: string) => void): Promise<void> {
  let removed = false;
  let failed = false;
  for (const name of LEGACY_ORDER_FILES) {
    try {
      if (await remove(path.join(dir, name))) removed = true;
    } catch {
      failed = true;
    }
  }
  if (removed) log(LEGACY_ORDER_FILES_REMOVED);
  if (failed) log(LEGACY_ORDER_FILES_FAILED);
}
