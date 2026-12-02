/**
 * The pinned Account tab (docs/screen.md rule 6, Kenning's decision 46): every position and order (the account panel in full, on the shared
 * account client), the track record (as it was, Kenning's decision 46 point 3), and the status section as App showed it: the "improvedbroccoli" heading,
 * the Core and Data channel rows, the key panel and the perps subaccount section (decision 50), kept to a narrow column (Kenning's decision 53, item 9: the status line shows them too) so the
 * account gets the width. The packaged check finds those by their labels and the heading's text. The tab stays mounted while another is
 * shown, so it tells the panel when it is in view: names and live bids are asked for only then.
 */
import { useRef, useSyncExternalStore } from 'react';
import type { CoreState, Environment, KeyStatus, KeysApi } from '@improvedbroccoli/protocol';
import { useInView } from '../account/account-extras';
import { AccountPanel } from '../account/AccountPanel';
import { feedSnapshot, liveClient, subscribeChannel } from '../channel';
import { WindowEnvironment } from '../controls/WindowEnvironment';
import { coreStateLabel, type Tone } from '../core-state-label';
import { channelLabel, type ChannelStatus } from '../data-port';
import { KeyPanel } from '../KeyPanel';
import { useSectionZoom, zoomClass, ZoomBackdrop, ZoomButton } from '../section-zoom';
import { sharedAccountClient } from '../shell/shared-account';
import { TrackRecordPanel } from '../TrackRecordPanel';
import { createPerpsSubaccountClient } from './perps-subaccount-client';
import { PerpsSubaccountSection } from './PerpsSubaccountSection';
import { RecordsSection } from './RecordsSection';
import s from './AccountTab.module.css';

/** The perps subaccount section's requests, on the live data channel (decision 50). */
const perpsSubaccountClient = createPerpsSubaccountClient(liveClient);

const TONE_COLOR: Record<Tone, string> = { ok: 'var(--improvedbroccoli-success-text)', wait: 'var(--improvedbroccoli-warning)', bad: 'var(--improvedbroccoli-danger-text)' };

export interface AccountTabProps {
  /** The account's Open: the shell opens (or shows) the market's event tab. */
  onOpen: (ticker: string) => void;
  /** What App's status section was given. */
  keys: KeysApi | undefined;
  keyStatus: KeyStatus | null;
  latestKeyStatus: () => KeyStatus | null;
  onKeyStatus: (s: KeyStatus) => void;
  onRecheckKeys: () => void;
  coreState: CoreState | null;
  channel: ChannelStatus;
  environment: Environment;
}

export function AccountTab(props: AccountTabProps) {
  const state = coreStateLabel(props.coreState);
  const chan = channelLabel(props.channel, props.coreState);
  const root = useRef<HTMLDivElement>(null);
  const inView = useInView(root);
  const zoom = useSectionZoom(root);
  const feed = useSyncExternalStore(subscribeChannel, feedSnapshot, feedSnapshot);
  return (
    <WindowEnvironment>
      <div className={s.tab} data-testid="account-tab" ref={root}>
        <ZoomBackdrop zoomed={zoom.zoomed} onClose={zoom.close} />
        <div data-section="status" className={zoomClass(`${s.section} ${s.own} ${s.status}`, zoom.zoomed, 'Status')}>
          <ZoomButton name="Status" zoomed={zoom.zoomed} onToggle={zoom.toggle} />
          <div className={s.scroll}>
            <h1 style={{ margin: 0, fontSize: 18 }} onDoubleClick={() => zoom.toggle('Status')}>improvedbroccoli</h1>
            <div className={s.pair}>
              <Row label="Core" text={state.text} tone={state.tone} />
              <Row label="Data channel" text={chan.text} tone={chan.tone} />
            </div>
            <KeyPanel keys={props.keys} status={props.keyStatus} latest={props.latestKeyStatus} onStatus={props.onKeyStatus} onRecheck={props.onRecheckKeys} environment={props.environment} />
            <PerpsSubaccountSection client={perpsSubaccountClient} shown={inView} subaccount={props.keyStatus?.perpsSubaccount} />
            <RecordsSection />
          </div>
        </div>
        <div data-section="account" className={zoomClass(`${s.section} ${s.own}`, zoom.zoomed, 'Account')}>
          <ZoomButton name="Account" zoomed={zoom.zoomed} onToggle={zoom.toggle} />
          <div className={s.scroll}>
            <AccountPanel client={sharedAccountClient} onOpen={props.onOpen} watch={{ client: liveClient, feedLive: feed?.state === 'live', inView }} />
          </div>
        </div>
        <div data-section="track-record" className={zoomClass(`${s.section} ${s.view}`, zoom.zoomed, 'Track record')}>
          <ZoomButton name="Track record" zoomed={zoom.zoomed} onToggle={zoom.toggle} />
          <TrackRecordPanel />
        </div>
      </div>
    </WindowEnvironment>
  );
}

function Row({ label, text, tone }: { label: string; text: string; tone: Tone }) {
  return (
    <div>
      <div style={{ fontSize: 11, textTransform: 'uppercase', letterSpacing: 1, color: 'var(--improvedbroccoli-text-heading)' }}>{label}</div>
      <div style={{ fontSize: 14, color: TONE_COLOR[tone] }}>{text}</div>
    </div>
  );
}
