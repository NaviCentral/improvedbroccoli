/**
 * improvedbroccoli's dialogs: Ark UI's, styled as TradingView's: a dark box in the middle of the window, its title, the content, and the
 * buttons at the bottom right. A dialog opens in the window it was asked for from and keeps the focus inside while it is open. The prompt and the other dialogs close on Escape, their Cancel or Close button, or
 * a click outside them. A confirm closes only on Escape or one of its two buttons: it is an `alertdialog`, a question that wants an
 * answer, and Zag.js (under Ark UI) doesn't close one on a click outside. The focus goes back where it was.
 *
 * One dialog at a time, across all of improvedbroccoli's windows. Zag.js keeps its layer stack and its focus traps in module-level lists that
 * assume one document, and every window's dialogs run in the main window's page. A modal dialog makes its window ignore clicks, closing
 * it gives them back only if no other modal dialog is open in any window, and Escape and a click outside reach only the dialog opened
 * last: two dialogs open in two windows would leave one window ignoring every click until a restart. So a dialog asked for while another
 * is open, in any window, doesn't open: its `onCancel` is called, as if the owner had cancelled it, and the window the open one is in is
 * brought to the front (dialog-gate.ts). For the same reason a dialog can't open another dialog: the second is refused the same way.
 * A dialog open in a window that is closed is cancelled too.
 *
 * A dialog is shown by rendering it and closed by no longer rendering it, as before. As the packaged checks expect, `testId` names the
 * dialog and `${testId}-box` its box; the prompt's box and buttons keep their old test ids.
 */
import { Dialog as Ark, Portal, useEnvironmentContext } from '@ark-ui/react';
import type { ImprovedbroccoliBridge } from '@improvedbroccoli/protocol';
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Button } from './Button';
import s from './Dialog.module.css';
import { dialogGate } from './dialog-gate';
import { TextInput } from './TextInput';

export interface DialogShellProps {
  title: string;
  onCancel: () => void;
  children: ReactNode;
  testId: string;
  /** A box for a form: up to 640 px wide, and never wider than the window. Same as `size="wide"`. */
  wide?: boolean;
  /** The box's width: `normal` (up to 480 px), `wide` (640) or `tabs` (up to 760 px, for a dialog with tabs down its left);
   *  none is ever wider than the window. */
  size?: 'normal' | 'wide' | 'tabs';
  /** The buttons at the bottom right, Cancel first. */
  footer?: ReactNode;
  /** What has the focus when the dialog opens (the first thing that can take it, if not given). */
  initialFocus?: () => HTMLElement | null;
  /** Where the focus goes when the dialog closes, however it closes (if not given, Ark UI's way: the element that had it). A dialog
   *  opened from a right-click menu needs it: the menu's list is gone by the time the dialog closes, so there is nothing to give the
   *  focus back to and it would fall to the page. */
  finalFocus?: () => HTMLElement | null;
  /** `alertdialog` for a question the owner must answer. */
  role?: 'dialog' | 'alertdialog';
  /** Escape, before it closes the dialog: `preventDefault` keeps the dialog open (a prompt in the dialog's own row takes Escape first).
   *  The library listens for Escape before any element in the dialog sees it, so this is the only place to stop it. */
  onEscapeKeyDown?: (e: KeyboardEvent) => void;
}

export function DialogShell(props: DialogShellProps) {
  const { onCancel } = props;
  const size = props.size ?? (props.wide ? 'wide' : 'normal');
  const id = useId();
  const env = useEnvironmentContext();
  const [claimed, setClaimed] = useState(false);
  const cancel = useRef(onCancel);
  cancel.current = onCancel;
  // The gate is claimed before anything shows, so a dialog that may not open never reaches Zag.js. Its window is the one its
  // section is in (its WindowEnvironment), or the main window for the dialogs App opens.
  useLayoutEffect(() => {
    const win = env.getWindow();
    const holder = dialogGate.claim(id, win);
    if (holder) {
      // Main brings the open dialog's window to the front: the page can't, as Electron ignores `window.focus()` on another window.
      (window as unknown as { improvedbroccoli?: ImprovedbroccoliBridge }).improvedbroccoli?.windows?.raise(holder === window ? '' : holder.name);
      cancel.current();
      return;
    }
    setClaimed(true);
    // A window closed while its dialog is open: the dialog would stay mounted with its layer still in Zag.js's shared stack, and the
    // next dialog to close in the main window would leave it ignoring clicks. Cancelling it has its requester stop rendering it, which
    // takes the layer out.
    const gone = () => cancel.current();
    win.addEventListener('pagehide', gone);
    return () => {
      win.removeEventListener('pagehide', gone);
      dialogGate.release(id);
    };
  }, [env, id]);
  if (!claimed) return null;
  return (
    <Ark.Root
      open
      onOpenChange={(d) => {
        if (!d.open) onCancel();
      }}
      role={props.role ?? 'dialog'}
      initialFocusEl={props.initialFocus}
      finalFocusEl={props.finalFocus}
      // A dialog doesn't close because the focus moved outside it, only as the header says (Escape, its buttons, or a click outside
      // unless it's a confirm): a menu that opens a dialog gives the focus back to its own button as it closes, which would otherwise
      // close the new dialog at once. The focus trap brings the focus back in.
      onFocusOutside={(e) => e.preventDefault()}
      onEscapeKeyDown={props.onEscapeKeyDown}
    >
      <Portal>
        <Ark.Backdrop className={s.backdrop} />
        <Ark.Positioner className={s.positioner} data-testid={props.testId}>
          <Ark.Content className={size === 'normal' ? s.box : `${s.box} ${s[size]}`} data-testid={`${props.testId}-box`}>
            <Ark.Title className={s.title}>{props.title}</Ark.Title>
            {props.children}
            {props.footer !== undefined && <div className={s.footer}>{props.footer}</div>}
          </Ark.Content>
        </Ark.Positioner>
      </Portal>
    </Ark.Root>
  );
}

/**
 * Asks for one line of text. `validate` gives the problem with it (shown under the box), or undefined if there is none; `note`, a word about
 * it that doesn't stop it (a name that replaces one saved), shown there when there is no problem.
 */
export function PromptDialog(props: {
  title: string;
  label: string;
  initial?: string;
  confirmLabel?: string;
  validate: (text: string) => string | undefined;
  note?: (text: string) => string | undefined;
  onSubmit: (text: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState(props.initial ?? '');
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  // The text is selected as the dialog opens, so typing replaces it.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  const problem = props.validate(text);
  const submit = () => {
    if (!problem) props.onSubmit(text);
  };
  return (
    <DialogShell
      title={props.title}
      onCancel={props.onCancel}
      testId="prompt-dialog"
      initialFocus={() => input.current}
      footer={
        <>
          <Button variant="secondary" onClick={props.onCancel}>
            Cancel
          </Button>
          <Button variant="primary" data-testid="prompt-ok" disabled={problem !== undefined} onClick={submit}>
            {props.confirmLabel ?? 'OK'}
          </Button>
        </>
      }
    >
      <label className={s.label} htmlFor={id}>
        {props.label}
      </label>
      <TextInput
        id={id}
        ref={input}
        className={s.field}
        data-testid="prompt-input"
        value={text}
        aria-invalid={text.length > 0 && problem !== undefined}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') submit();
        }}
      />
      <div className={s.problem} role="status">
        {text.length > 0 ? (problem ?? props.note?.(text) ?? '') : ''}
      </div>
    </DialogShell>
  );
}

/**
 * Asks a yes-or-no question. `danger`: the answer deletes something, and its button says so in red. `finalFocus`: where the focus goes when
 * it closes, for a confirm opened from a menu item, whose list is gone by then.
 */
export function ConfirmDialog(props: { title: string; message: string; confirmLabel: string; danger?: boolean; onConfirm: () => void; onCancel: () => void; finalFocus?: () => HTMLElement | null }) {
  return (
    <DialogShell
      title={props.title}
      onCancel={props.onCancel}
      testId="confirm-dialog"
      role="alertdialog"
      finalFocus={props.finalFocus}
      footer={
        <>
          <Button variant="secondary" onClick={props.onCancel}>
            Cancel
          </Button>
          <Button variant={props.danger ? 'danger' : 'primary'} data-testid="confirm-ok" onClick={props.onConfirm}>
            {props.confirmLabel}
          </Button>
        </>
      }
    >
      <p className={s.message}>{props.message}</p>
    </DialogShell>
  );
}
