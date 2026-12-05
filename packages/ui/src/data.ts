/**
 * The page's one data client (`data-client.ts`), over the page's one request client and the channel's status (`channel.ts`). The panels
 * import their requests from here.
 */
import { channelSnapshot, liveClient, subscribeChannel } from './channel';
import { createDataClient } from './data-client';

const data = createDataClient(
  liveClient,
  { snapshot: channelSnapshot, subscribe: subscribeChannel },
  {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
  },
);

export const {
  getMarket,
  getCandles,
  getPerpMarket,
  getPerpCandles,
  getPerpBook,
  getPerpFunding,
  getPerpPremium,
  getPerpList,
  getOwnerFills,
  getEventHistory,
  followedLoad,
  followedSet,
  setOwnerProbabilities,
  setFairMethod,
  refreshValue,
  trackRecord,
  loadSettings,
  saveSettings,
  getWorkspace,
  saveWorkspace,
  getDrawings,
  saveDrawings,
  liveEvent,
  onCoreReset,
} = data;

export { HOLD_MS, isCancelled, RequestCancelled, WAIT_MS } from './data-client';
export type { EventHistoryReply, FollowedReply, Pending, PerpMarketReply, SettingsReply, TrackRecordReply, WorkspaceReply } from './data-client';
