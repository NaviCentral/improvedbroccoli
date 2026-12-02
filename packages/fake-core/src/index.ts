// The fake core's public surface (KaDesk's decision 62): a stand-in for the core and the preload, for the window's Playwright tests.
// Not shipped: no source of packages/core, packages/ui or apps/desktop imports it; packages/core's cross-check tests import its Node side
// (`@improvedbroccoli/fake-core/core`, core-side.ts), as a devDependency.
export { FakeCore } from './fake-core';
export type { FakeCoreOptions, FakeMarketSpec } from './fake-core';
export { FakeEvents, EVENTS_UNAVAILABLE, MAX_FOLLOWED_SERIES, MAX_LIVE_SUBSCRIPTIONS, TOO_MANY_LIVE } from './fake-events';
export type { FakeEventsOptions, OwnerFileState } from './fake-events';
export { FAKE_EVENT_READ_AT, emptyEventView, eventMarket, eventView } from './event-view';
export type { EventMarketSpec } from './event-view';
export { FakeLadder, historyMarket } from './fake-ladder';
export type { FakeLadderOptions, HistoryBar, HistoryMarketSpec, LadderFailure } from './fake-ladder';
export { FakePageData } from './fake-page-data';
export type { FakePageDataOptions } from './fake-page-data';
export { FAKE_COIN_PERP, FAKE_FX_PERP, FAKE_SHARE_PERP, FakePerps, NO_SUCH_PERP, PERP_READ_FAILED, PERP_READ_REFUSED } from './fake-perps';
export type { FakePerpsOptions, PerpRead, PerpReadKind } from './fake-perps';
export { FAKE_PERPS_MARKETS, FAKE_PERPS_SUBACCOUNT, FakePerpsTicket, NOT_A_PERPS_MARKET, PERPS_READ_FAILED as PERPS_TICKET_READ_FAILED } from './fake-perps-ticket';
export type { FakePerpsTicketOptions } from './fake-perps-ticket';
export { FakeTrackRecord, TRACK_RECORD_UNAVAILABLE, TRACK_SETTLE_MARGIN_SEC, TRACK_STORAGE_DOWN, trackOutcome, trackSnapshot, trackSnapshotMarket } from './fake-track-record';
export type { FakeTrackRecordOptions, TrackOutcomeSpec, TrackRecordFailure, TrackRecordSpec, TrackSnapshotMarketSpec, TrackSnapshotSpec } from './fake-track-record';
export { FakeTrading, FAKE_ACCOUNT_POLL_MS, FAKE_DAY, FAKE_FUNDING_KEPT, FAKE_FUNDING_OFF, FAKE_REFRESH_MS, FAKE_TICKET_POLL_MS } from './fake-trading';
export type { FakeTradingOptions } from './fake-trading';
export { PER_ORDER_CAP, costOf, dayCapFor, placeRefusal, previewOf, slippageOf } from './fake-checks';
export type { CheckContext, FakeMarketState } from './fake-checks';
export { SHIM_CONNECTED, SHIM_KILL_SWITCH, SHIM_RECEIVE, installFakePreload } from './page-shim';
export type { ShimConfig, ShimControl } from './page-shim';
export { FAKE_KILL_GROUPS, FAKE_KILL_STEP_MS, startFakeDesk } from './desk';
export type { FakeDesk, FakeDeskOptions, FakeKillSwitchStep } from './desk';
