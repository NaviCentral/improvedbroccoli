/**
 * The size of an element and the pixel density of the window it is in. An element can be moved from one window to another while it
 * is mounted. An element is watched by the resize observer of ITS window, so
 * the observer is made again whenever the element's document changes; and because a move between windows is not always a resize,
 * the size and density are also checked once a second. The state only changes when a value does, so a check that finds nothing new
 * re-renders nothing.
 */
import { useEffect, useState, type RefObject } from 'react';

export interface ElementSize {
  w: number;
  h: number;
  /** The window's `devicePixelRatio`. */
  ratio: number;
}

export function useElementSize(ref: RefObject<HTMLElement | null>, min = 50): ElementSize {
  const [size, setSize] = useState<ElementSize>({ w: 300, h: 200, ratio: 1 });
  useEffect(() => {
    const host = ref.current;
    if (!host) return;
    let observer: ResizeObserver | undefined;
    let observedIn: Document | undefined;
    const measure = () => {
      // The element may have moved to another window since the observer was made: watch it from there.
      if (host.ownerDocument !== observedIn) {
        observer?.disconnect();
        observedIn = host.ownerDocument;
        const Observer = observedIn.defaultView?.ResizeObserver ?? ResizeObserver;
        observer = new Observer(measure);
        observer.observe(host);
      }
      const next: ElementSize = { w: Math.max(min, host.clientWidth), h: Math.max(min, host.clientHeight), ratio: host.ownerDocument.defaultView?.devicePixelRatio ?? 1 };
      setSize((prev) => (prev.w === next.w && prev.h === next.h && prev.ratio === next.ratio ? prev : next));
    };
    measure();
    const poll = setInterval(measure, 1000);
    return () => {
      observer?.disconnect();
      clearInterval(poll);
    };
  }, [ref, min]);
  return size;
}
