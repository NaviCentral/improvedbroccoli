/**
 * The page's settings: the one shared store (`app-settings-store.ts`) wired to the data channel, and the hook the panels and the app use. It asks the core for the settings when first used and again when the core is replaced.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { loadSettings, onCoreReset, saveSettings } from './data';
import { createAppSettingsStore, type AppSettingsSnapshot } from './app-settings-store';

export const appSettings = createAppSettingsStore({
  load: () => loadSettings().promise,
  save: (settings) => saveSettings(settings).promise,
});

// The core was replaced: what it said before is old.
onCoreReset(() => appSettings.reload());

export function useAppSettings(): AppSettingsSnapshot {
  useEffect(() => appSettings.ensureLoaded(), []);
  return useSyncExternalStore(appSettings.subscribe, appSettings.getSnapshot);
}
