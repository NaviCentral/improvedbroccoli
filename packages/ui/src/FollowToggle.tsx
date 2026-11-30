/**
 * The follow toggle: whether a series is followed, and a button to follow or unfollow it. Following makes improvedbroccoli take a
 * snapshot of each of the series' events at its horizons before the close (the track record); unfollowing stops new snapshots
 * and keeps those taken. It sits in the Ladder's header and the Track record panel's, and both read the one shared list, so a change
 * in one shows in the other. The core refuses a follow beyond its limit; its reason is shown beside the button, for the series it
 * came from only. When the list could not be read, that is said too, instead of leaving a button that is quietly off. When the saved
 * file was damaged and the core restored it from a backup or started empty, a note says so; it has no dismiss
 * button and stays while the core reports it, as a list that may be missing series is worth
 * checking before the snapshots are relied on.
 */
import { useEffect, useRef, useState } from 'react';
import { Button } from './controls';
import text from './controls/text.module.css';
import { followed, useFollowed } from './followed';
import { isFollowed } from './followed-store';
import s from './FollowToggle.module.css';

const NOTICE_WORDS = {
  'restored-from-backup': 'The followed series were restored from a backup; check the list.',
  'started-empty': 'The followed-series file couldn’t be read; the list started empty.',
} as const;

/**
 * `testId` is the button's; the notes beside it take it as their prefix. Two toggles can be on screen at once (the panel's header and
 * its empty state), so each needs its own. The file notice is about the whole list, so the second one passes `showNotice={false}`
 * rather than say it twice.
 */
export function FollowToggle({ seriesTicker, testId = 'follow-toggle', showNotice = true }: { seriesTicker: string | undefined; testId?: string; showNotice?: boolean }) {
  const snapshot = useFollowed();
  const [busy, setBusy] = useState(false);
  // A refusal is kept with the series it was about, and shown only beside that one.
  const [refusal, setRefusal] = useState<{ series: string; reason: string } | undefined>(undefined);
  const mounted = useRef(true);
  const current = useRef(seriesTicker);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    current.current = seriesTicker;
    setRefusal(undefined);
  }, [seriesTicker]);

  const on = isFollowed(snapshot, seriesTicker);
  const ready = snapshot.state === 'ready' || (snapshot.state === 'failed' && snapshot.series.length > 0);
  const loadFailed = snapshot.state === 'failed';
  const toggle = async () => {
    if (!seriesTicker || busy) return;
    setBusy(true);
    setRefusal(undefined);
    const reason = await followed.set(seriesTicker, !on);
    if (!mounted.current) return;
    setBusy(false);
    // The answer comes after the owner may have moved on: a refusal of another series is not this one's to show.
    if (reason && current.current === seriesTicker) setRefusal({ series: seriesTicker, reason });
  };

  const shownRefusal = refusal && refusal.series === seriesTicker ? refusal.reason : '';
  const loadFailure = `Couldn’t read the followed series: ${snapshot.error || 'the request failed'}. improvedbroccoli is trying again.`;
  const title = !seriesTicker
    ? 'The series is known once the event has been read'
    : snapshot.state === 'loading'
      ? 'Reading the followed series…'
      : !ready
        ? loadFailure
        : on
          ? `Following ${seriesTicker}: improvedbroccoli takes a snapshot of each of its events before it closes. Click to stop; the snapshots taken are kept.`
          : `Follow ${seriesTicker}: improvedbroccoli will take a snapshot of each of its events before it closes, to build its track record.`;

  return (
    <span className={s.root}>
      <Button
        variant="chip"
        data-testid={testId}
        data-followed={on ? 'true' : 'false'}
        pressed={on}
        disabled={!seriesTicker || !ready || busy}
        title={title}
        onClick={() => void toggle()}
      >
        {on ? 'Following' : 'Follow'}
      </Button>
      {seriesTicker && loadFailed && (
        <span data-testid={`${testId}-load-failed`} role="status" className={`${s.refusal} ${text.warning}`} title={loadFailure}>
          {ready ? 'The list may be out of date' : 'Couldn’t read the followed series'}
        </span>
      )}
      {showNotice && snapshot.notice && (
        <span data-testid={`${testId}-notice`} role="status" className={`${s.notice} ${text.warning}`}>
          {NOTICE_WORDS[snapshot.notice]}
        </span>
      )}
      {shownRefusal && (
        <span data-testid={`${testId}-refusal`} role="status" className={`${s.refusal} ${text.warning}`} title={shownRefusal}>
          {shownRefusal}
        </span>
      )}
    </span>
  );
}
