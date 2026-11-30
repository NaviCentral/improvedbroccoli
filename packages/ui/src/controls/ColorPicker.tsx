/**
 * improvedbroccoli's colour control: a small swatch that opens a palette, an opacity slider and a hex field, as TradingView's colour
 * picker does. It is built on Ark UI's Popover with plain buttons and a range input, not on Ark UI's ColorPicker: that one holds its own
 * colour model (a colour object, formats, an area and sliders in hue, saturation and brightness) and a palette of fixed colours would
 * have to be driven through it, against its grain, for no gain.
 *
 * It opens inside a modal dialog (the indicator settings). The popover is modal itself: Zag.js's focus trap of the dialog pulls the focus
 * back from anything outside the dialog unless another trap is above it, and a modal popover is that trap. It also puts its own layer on
 * the stack, so Escape closes the popover and not the dialog, and the focus goes back to the swatch. Its z-index is the menus' (above
 * dialogs), as a select's list in a dialog.
 *
 * As the packaged checks expect: `testId` names the swatch button, `${testId}-popover` the popover, `${testId}-swatch-${i}` each palette
 * swatch (row by row, from the top left), `${testId}-opacity` the slider and `${testId}-hex` the hex field.
 *
 * What commits, and when: a swatch click calls `onChange` at once; the opacity slider shows its value only
 * inside the popover while it is dragged or moved by the keys and calls `onChange` once when it is released (pointer up, key up, blur, or
 * the popover closing while it is held), because each call re-gives the chart up to 50,000 volume bars; the hex field applies on Enter or
 * when the focus moves on to another element of the popover (Tab), and the focus leaving the popover (Escape, a click outside, another
 * window) drops an unapplied text, whichever comes first, the field's blur or the popover's closing. Six hex digits keep the current
 * opacity, as a swatch does. Only a colour that differs from the saved one calls `onChange`, so a colour left unchanged keeps following
 * the theme.
 *
 * The palette is a radio group whose arrow keys move the focus only, and Space or Enter picks (not the arrows, as the radio pattern has
 * it): each pick redraws the chart, so moving through the colours must not pick them.
 */
import { Popover, Portal } from '@ark-ui/react';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import s from './ColorPicker.module.css';
import { TextInput } from './TextInput';
import { useCloseOnWindowBlur } from './close-on-blur';
import { opacityPercent, opaqueHex, parseHexField, resolveHexDraft, toSavedHex, withOpacityOf, withOpacityPercent } from './color-value';

export interface ColorPickerProps {
  /** The colour shown: '#rgb', '#rrggbb', '#rrggbbaa', 'rgb(r, g, b)' or 'rgba(r, g, b, a)'. */
  value: string;
  /** Called with the picked colour, always lower case: '#rrggbb' when fully opaque, else '#rrggbbaa'. */
  onChange: (value: string) => void;
  /** The swatch button's accessible name, e.g. "Line colour". */
  label: string;
  /** The swatch button's data-testid; the popover is `${testId}-popover`, the palette's swatches `${testId}-swatch-${i}`, the opacity slider `${testId}-opacity`, the hex field `${testId}-hex`. */
  testId: string;
  disabled?: boolean;
}

const COLUMNS = 10;

/** improvedbroccoli's palette: greys from white to black, then hues from light to dark in rows of ten. Plain hex, improvedbroccoli's own values. */
export const PALETTE: readonly string[] = [
  '#ffffff', '#dbdbdb', '#b2b5be', '#9598a1', '#787b86', '#5d606b', '#434651', '#2a2e39', '#131722', '#000000',
  '#fac6c6', '#ffdec2', '#fff5c2', '#d3eed4', '#c6faf0', '#c2f8ff', '#c3d5fd', '#d4c8f9', '#efcbf6', '#f9c8d8',
  '#f79797', '#ffc38f', '#ffec8f', '#aee0af', '#97f7e4', '#8ff2ff', '#92b2fc', '#b09af4', '#e2a0ee', '#f49ab8',
  '#f25f5f', '#ffa352', '#ffe252', '#81cf84', '#5ff2d5', '#52ebff', '#5687fb', '#8663ee', '#d36ce5', '#ee6391',
  '#ed2626', '#ff8214', '#ffd814', '#55be58', '#26edc6', '#14e4ff', '#1a5df9', '#5b2ce8', '#c338dc', '#e82c6a',
  '#c61010', '#d66400', '#d6b200', '#3b9b3e', '#10c6a2', '#00bdd6', '#0542d1', '#4015c1', '#a020b6', '#c1154f',
  '#8e0b0b', '#994700', '#997f00', '#2a6f2c', '#0b8e74', '#008799', '#042f95', '#2e0f8a', '#721782', '#8a0f38',
];

export function ColorPicker(props: ColorPickerProps) {
  const { onChange } = props;
  const saved = toSavedHex(props.value);
  // A value that can't be read is shown as it is (the browser may know it) and treated as opaque black when changed.
  const current = saved ?? '#000000';
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  // Set while the popover closes by Escape, a click outside or the window losing the focus, so the blur that follows does not apply a
  // hex text the owner has not accepted; cleared when it opens.
  const discarding = useRef(false);

  // An unreadable value marks no swatch as the current one.
  const selected = saved === null ? null : opaqueHex(saved);
  const selectedIndex = selected === null ? -1 : PALETTE.indexOf(selected);
  const [focusIndex, setFocusIndex] = useState(Math.max(0, selectedIndex));
  const [draft, setDraft] = useState(current);
  // The opacity slider's value while it is held, or null: it shows in the popover only and is handed on when the slider is released.
  const [slide, setSlide] = useState<number | null>(null);
  const slideRef = useRef<number | null>(null);
  // The field follows the colour when it changes some other way (a swatch, the slider, the value given).
  useEffect(() => setDraft(current), [current]);

  const close = () => {
    // A slider value still held is applied, whichever comes first, the slider's blur or the closing; a hex text is dropped.
    commitSlide();
    discarding.current = true;
    setOpen(false);
  };
  useCloseOnWindowBlur(open, button, close);

  const percent = opacityPercent(current);
  const shownPercent = slide ?? percent;
  const shownColor = slide === null ? (saved ?? props.value) : (withOpacityPercent(current, slide) ?? props.value);
  const setSlideValue = (v: number | null) => {
    slideRef.current = v;
    setSlide(v);
  };
  const commitSlide = () => {
    const v = slideRef.current;
    if (v === null) return;
    setSlideValue(null);
    const next = withOpacityPercent(current, v);
    if (next !== null && next !== saved) onChange(next);
  };
  const applyDraft = () => {
    const r = resolveHexDraft(draft, current);
    setDraft(r.draft);
    if (r.apply !== null) onChange(r.apply);
  };
  const moveFocus = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowDown' ? COLUMNS : e.key === 'ArrowUp' ? -COLUMNS : 0;
    if (step === 0) return;
    e.preventDefault();
    const next = focusIndex + step;
    if (next < 0 || next >= PALETTE.length) return;
    setFocusIndex(next);
    (grid.current?.querySelectorAll<HTMLButtonElement>('button')[next])?.focus();
  };

  return (
    <Popover.Root
      open={open}
      onOpenChange={(d) => {
        if (d.open) {
          // Each opening starts clean: the field shows the current colour, the slider has no held value, and the palette's tab stop is on
          // the current colour's swatch before Zag.js moves the focus in.
          discarding.current = false;
          setDraft(current);
          setSlideValue(null);
          setFocusIndex(Math.max(0, selectedIndex));
          setOpen(true);
        } else close();
      }}
      modal
      lazyMount
      unmountOnExit
      positioning={{ placement: 'bottom-start', gutter: 4 }}
    >
      <Popover.Trigger
        ref={button}
        className={s.swatch}
        disabled={props.disabled}
        aria-label={saved === null ? props.label : `${props.label}, ${saved}`}
        title={props.label}
        data-testid={props.testId}
        data-value={saved ?? undefined}
      >
        <span className={s.fill} style={{ background: shownColor }} />
      </Popover.Trigger>
      <Portal>
        <Popover.Positioner className={s.positioner}>
          <Popover.Content ref={content} className={s.popover} data-testid={`${props.testId}-popover`} aria-label={props.label}>
            <div ref={grid} className={s.grid} role="radiogroup" aria-label="Colours" onKeyDown={moveFocus}>
              {PALETTE.map((hex, i) => (
                <button
                  key={hex}
                  type="button"
                  className={s.cell}
                  style={{ background: hex }}
                  role="radio"
                  aria-checked={hex === selected}
                  aria-label={hex}
                  title={hex}
                  tabIndex={i === focusIndex ? 0 : -1}
                  data-testid={`${props.testId}-swatch-${i}`}
                  data-value={hex}
                  onFocus={() => setFocusIndex(i)}
                  onClick={() => {
                    const next = withOpacityOf(hex, current);
                    if (next !== null && next !== saved) onChange(next);
                  }}
                />
              ))}
            </div>
            <div className={s.row}>
              <label className={s.rowLabel} htmlFor={`${props.testId}-opacity`}>
                Opacity
              </label>
              <input
                id={`${props.testId}-opacity`}
                className={s.slider}
                type="range"
                min={0}
                max={100}
                step={1}
                value={shownPercent}
                aria-valuetext={`${shownPercent}%`}
                data-testid={`${props.testId}-opacity`}
                onChange={(e) => setSlideValue(Number(e.target.value))}
                onPointerUp={commitSlide}
                onPointerCancel={commitSlide}
                onKeyUp={commitSlide}
                onBlur={commitSlide}
              />
              <span className={s.percent} data-testid={`${props.testId}-opacity-value`}>
                {shownPercent}%
              </span>
            </div>
            <div className={s.row}>
              <label className={s.rowLabel} htmlFor={`${props.testId}-hex`}>
                Hex
              </label>
              <TextInput
                id={`${props.testId}-hex`}
                className={s.hex}
                type="text"
                spellCheck={false}
                autoComplete="off"
                maxLength={9}
                value={draft}
                aria-invalid={draft !== current && parseHexField(draft) === null}
                data-testid={`${props.testId}-hex`}
                onChange={(e) => setDraft(e.target.value)}
                onBlur={(e) => {
                  // Leaving the field for another part of the popover (Tab) applies the text; leaving the popover (a click outside, Escape,
                  // another window) drops it, whichever comes first, the blur or the popover's closing.
                  // No `instanceof Node`: in a pop-out the node belongs to that window, whose `Node` is not this one.
                  const to = e.relatedTarget as Node | null;
                  if (!discarding.current && to !== null && content.current?.contains(to)) applyDraft();
                  else setDraft(current);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    applyDraft();
                  }
                }}
              />
            </div>
          </Popover.Content>
        </Popover.Positioner>
      </Portal>
    </Popover.Root>
  );
}
