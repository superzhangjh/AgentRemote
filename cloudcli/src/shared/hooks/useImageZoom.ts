import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';

// Bounds and feel of the pinch/double-tap/wheel zoom. They live here because
// this hook is their only consumer.
const MIN_IMAGE_SCALE = 1;
const MAX_IMAGE_SCALE = 6;
// Scale a double-tap/double-click jumps to before it can zoom back out.
const DOUBLE_TAP_SCALE = 2.5;
// Two taps closer than these (milliseconds, pixels) count as one double-tap.
const DOUBLE_TAP_INTERVAL_MS = 300;
const DOUBLE_TAP_DISTANCE_PX = 30;
// Wheel zoom is exponential, so a notch feels the same at every scale.
const WHEEL_ZOOM_SENSITIVITY = 0.0015;
// Movement past this many pixels marks a gesture as a drag rather than a tap.
const DRAG_THRESHOLD_PX = 4;

/** Clamps a requested scale into the supported zoom range. */
const clampScale = (value: number): number => Math.min(MAX_IMAGE_SCALE, Math.max(MIN_IMAGE_SCALE, value));

/** A point in viewport (client) coordinates. */
type ZoomPoint = { x: number; y: number };

/** Zoom/pan state applied to the image as `translate(...) scale(...)`. */
type ImageZoomTransform = { scale: number; x: number; y: number };

/** Snapshot taken when a single-pointer pan begins, so each move is absolute. */
type PanBaseline = { pointerId: number; start: ZoomPoint; translate: ZoomPoint; scale: number };

/** Snapshot taken when a two-pointer pinch begins, so each move is absolute. */
type PinchBaseline = {
  startDistance: number;
  startScale: number;
  startTranslate: ZoomPoint;
  startAnchor: ZoomPoint;
};

/** Pointer/wheel handlers to spread onto the zoom surface element. */
type ImageZoomHandlers = {
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
};

/**
 * Adds pinch-zoom, double-tap/double-click zoom, drag-to-pan and wheel-zoom to a
 * single image. Used by chat's ImageLightbox, file-tree's ImageViewer and
 * code-editor's CodeEditorMediaPreview, so a portrait image can be enlarged on
 * a phone. Attach `containerRef` to the element that frames the image (it is
 * also the gesture surface) and `imageRef` to the `<img>`; the consumers add
 * `touch-none` to the surface so the browser leaves the gestures to us.
 */
export function useImageZoom() {
  // Applied to the image as a CSS transform; the hook's only rendered output.
  const [transform, setTransform] = useState<ImageZoomTransform>({ scale: MIN_IMAGE_SCALE, x: 0, y: 0 });
  // A ref mirror of `transform` so rapid pointer/wheel events read the value the
  // previous event committed instead of waiting for React to re-render.
  const transformRef = useRef<ImageZoomTransform>(transform);
  const imageRef = useRef<HTMLImageElement | null>(null);
  // The element is kept as a ref for clamping and as state so the non-passive
  // wheel listener can re-attach when a conditionally rendered surface mounts.
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [containerElement, setContainerElement] = useState<HTMLDivElement | null>(null);

  // Tracks every active pointer by id so one finger can pan while two pinch.
  const pointersRef = useRef(new Map<number, ZoomPoint>());
  const panRef = useRef<PanBaseline | null>(null);
  const pinchRef = useRef<PinchBaseline | null>(null);
  // True once the current gesture moved; keeps a drag from also counting as a
  // tap and lets the lightbox ignore the click that follows a pan.
  const gestureMovedRef = useRef(false);
  // Time and place of the last tap, for detecting a touch or mouse double-tap.
  const lastTapRef = useRef<{ time: number; point: ZoomPoint } | null>(null);

  const setContainerRef = useCallback((node: HTMLDivElement | null) => {
    containerRef.current = node;
    setContainerElement(node);
  }, []);

  // Keeps the image centered when zoomed out and inside the frame when zoomed
  // in, so panning can never fling the image fully off-screen.
  const clampToBounds = useCallback((next: ImageZoomTransform): ImageZoomTransform => {
    // Zooming back to the minimum re-centers the image.
    if (next.scale <= MIN_IMAGE_SCALE) {
      return { scale: MIN_IMAGE_SCALE, x: 0, y: 0 };
    }
    const container = containerRef.current;
    const image = imageRef.current;
    if (!container || !image) return next;
    const maxX = Math.max(0, (image.offsetWidth * next.scale - container.clientWidth) / 2);
    const maxY = Math.max(0, (image.offsetHeight * next.scale - container.clientHeight) / 2);
    return {
      scale: next.scale,
      x: Math.min(maxX, Math.max(-maxX, next.x)),
      y: Math.min(maxY, Math.max(-maxY, next.y)),
    };
  }, []);

  const commit = useCallback(
    (next: ImageZoomTransform) => {
      const clamped = clampToBounds(next);
      const current = transformRef.current;
      // Skip no-op updates so panning against the bounds does not re-render.
      if (clamped.scale === current.scale && clamped.x === current.x && clamped.y === current.y) return;
      transformRef.current = clamped;
      setTransform(clamped);
    },
    [clampToBounds],
  );

  // Converts a viewport point into an offset from the image center, which is the
  // origin the CSS transform scales and translates around.
  const toAnchor = useCallback((point: ZoomPoint): ZoomPoint => {
    const container = containerRef.current;
    if (!container) return { x: 0, y: 0 };
    const rect = container.getBoundingClientRect();
    return { x: point.x - (rect.left + rect.width / 2), y: point.y - (rect.top + rect.height / 2) };
  }, []);

  // Zooms to `targetScale` while holding the image point under `anchor` fixed.
  const zoomAt = useCallback(
    (targetScale: number, anchor: ZoomPoint) => {
      const current = transformRef.current;
      const scale = clampScale(targetScale);
      const ratio = scale / current.scale;
      commit({
        scale,
        x: anchor.x - (anchor.x - current.x) * ratio,
        y: anchor.y - (anchor.y - current.y) * ratio,
      });
    },
    [commit],
  );

  const resetZoom = useCallback(() => commit({ scale: MIN_IMAGE_SCALE, x: 0, y: 0 }), [commit]);

  const createPinchBaseline = useCallback((): PinchBaseline | null => {
    const [first, second] = [...pointersRef.current.values()];
    if (!first || !second) return null;
    const current = transformRef.current;
    return {
      startDistance: Math.max(1, Math.hypot(first.x - second.x, first.y - second.y)),
      startScale: current.scale,
      startTranslate: { x: current.x, y: current.y },
      startAnchor: toAnchor({ x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 }),
    };
  }, [toAnchor]);

  // Toggles zoom on a double-tap/double-click, detected by hand so it works
  // identically for touch and mouse without waiting on a native dblclick.
  const handleTap = useCallback(
    (point: ZoomPoint) => {
      const previous = lastTapRef.current;
      const now = Date.now();
      if (
        previous &&
        now - previous.time <= DOUBLE_TAP_INTERVAL_MS &&
        Math.hypot(point.x - previous.point.x, point.y - previous.point.y) <= DOUBLE_TAP_DISTANCE_PX
      ) {
        lastTapRef.current = null;
        const zoomedOut = transformRef.current.scale <= MIN_IMAGE_SCALE + 0.01;
        zoomAt(zoomedOut ? DOUBLE_TAP_SCALE : MIN_IMAGE_SCALE, toAnchor(point));
        return;
      }
      lastTapRef.current = { time: now, point };
    },
    [toAnchor, zoomAt],
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      // Ignore secondary mouse buttons so their context menus still work.
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      const point = { x: event.clientX, y: event.clientY };
      pointersRef.current.set(event.pointerId, point);
      gestureMovedRef.current = false;

      if (pointersRef.current.size === 1) {
        const current = transformRef.current;
        panRef.current = {
          pointerId: event.pointerId,
          start: point,
          translate: { x: current.x, y: current.y },
          scale: current.scale,
        };
        pinchRef.current = null;
      } else if (pointersRef.current.size === 2) {
        panRef.current = null;
        pinchRef.current = createPinchBaseline();
        // A pinch must never be mistaken for a tap that closes the lightbox.
        gestureMovedRef.current = true;
      }
    },
    [createPinchBaseline],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (!pointersRef.current.has(event.pointerId)) return;
      const point = { x: event.clientX, y: event.clientY };
      pointersRef.current.set(event.pointerId, point);

      if (pointersRef.current.size >= 2) {
        const pinch = pinchRef.current ?? createPinchBaseline();
        pinchRef.current = pinch;
        const [first, second] = [...pointersRef.current.values()];
        if (!pinch || !first || !second) return;
        const distance = Math.max(1, Math.hypot(first.x - second.x, first.y - second.y));
        const scale = clampScale(pinch.startScale * (distance / pinch.startDistance));
        const anchor = toAnchor({ x: (first.x + second.x) / 2, y: (first.y + second.y) / 2 });
        const ratio = scale / pinch.startScale;
        commit({
          scale,
          x: anchor.x - (pinch.startAnchor.x - pinch.startTranslate.x) * ratio,
          y: anchor.y - (pinch.startAnchor.y - pinch.startTranslate.y) * ratio,
        });
        gestureMovedRef.current = true;
        return;
      }

      const pan = panRef.current;
      if (!pan || pan.pointerId !== event.pointerId) return;
      const dx = point.x - pan.start.x;
      const dy = point.y - pan.start.y;
      if (!gestureMovedRef.current && Math.hypot(dx, dy) <= DRAG_THRESHOLD_PX) return;
      gestureMovedRef.current = true;
      commit({ scale: pan.scale, x: pan.translate.x + dx, y: pan.translate.y + dy });
    },
    [commit, createPinchBaseline, toAnchor],
  );

  const handlePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const point = pointersRef.current.get(event.pointerId);
      pointersRef.current.delete(event.pointerId);

      if (pointersRef.current.size === 1) {
        // A finger remains after a pinch: re-base panning on it so the image
        // does not jump when the gesture switches back to a single pointer.
        const [remainingId] = [...pointersRef.current.keys()];
        const remaining = pointersRef.current.get(remainingId);
        if (remaining) {
          const current = transformRef.current;
          panRef.current = {
            pointerId: remainingId,
            start: remaining,
            translate: { x: current.x, y: current.y },
            scale: current.scale,
          };
        }
        pinchRef.current = null;
        return;
      }

      if (pointersRef.current.size === 0) {
        panRef.current = null;
        pinchRef.current = null;
        if (gestureMovedRef.current) {
          lastTapRef.current = null;
        } else if (point) {
          handleTap(point);
        }
      }
    },
    [handleTap],
  );

  // Wheel-zoom is attached natively so it can call preventDefault even though
  // React registers wheel handlers as passive.
  useEffect(() => {
    if (!containerElement) return;
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      const nextScale = clampScale(transformRef.current.scale * Math.exp(-event.deltaY * WHEEL_ZOOM_SENSITIVITY));
      if (nextScale === transformRef.current.scale) return;
      zoomAt(nextScale, toAnchor({ x: event.clientX, y: event.clientY }));
    };
    containerElement.addEventListener('wheel', handleWheel, { passive: false });
    return () => containerElement.removeEventListener('wheel', handleWheel);
  }, [containerElement, toAnchor, zoomAt]);

  const handlers = useMemo<ImageZoomHandlers>(
    () => ({
      onPointerDown: handlePointerDown,
      onPointerMove: handlePointerMove,
      onPointerUp: handlePointerUp,
      onPointerCancel: handlePointerUp,
    }),
    [handlePointerDown, handlePointerMove, handlePointerUp],
  );

  // Lets the lightbox ignore the click that follows a pan or pinch. Returns
  // true once per gesture.
  const consumeGesture = useCallback(() => {
    if (!gestureMovedRef.current) return false;
    gestureMovedRef.current = false;
    return true;
  }, []);

  return {
    containerRef: setContainerRef,
    imageRef,
    transform,
    handlers,
    isZoomed: transform.scale > MIN_IMAGE_SCALE + 0.01,
    resetZoom,
    consumeGesture,
  };
}
