import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import { useImageZoom } from '@/shared/hooks/useImageZoom';

// jsdom ships no PointerEvent, but the hook reads pointerId/pointerType from
// pointer events, so back the missing constructor with MouseEvent and copy the
// pointer-specific fields across.
if (typeof globalThis.PointerEvent !== 'function') {
  class PointerEventPolyfill extends MouseEvent {
    pointerId: number;
    pointerType: string;

    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
      this.pointerType = init.pointerType ?? 'mouse';
    }
  }
  globalThis.PointerEvent = PointerEventPolyfill as unknown as typeof PointerEvent;
}

/** Reads the transform the hook's consumer applies to the image. */
const readTransform = (element: HTMLElement) => {
  const match = element.style.transform.match(
    /translate3d\(([-\d.]+)px, ([-\d.]+)px, 0\) scale\(([-\d.]+)\)/,
  );
  if (!match) throw new Error(`Unexpected transform: ${element.style.transform}`);
  return { x: Number(match[1]), y: Number(match[2]), scale: Number(match[3]) };
};

/** Stands in for the image-viewer components that consume the hook. */
function ZoomHarness() {
  const { containerRef, imageRef, transform, handlers } = useImageZoom();
  return (
    <div ref={containerRef} {...handlers} data-testid="surface">
      <img
        ref={imageRef}
        alt="zoom me"
        data-testid="image"
        style={{ transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})` }}
      />
    </div>
  );
}

/** Gives jsdom elements a layout size so pan clamping can be exercised. */
const setLayout = (element: HTMLElement, size: number) => {
  for (const property of ['clientWidth', 'clientHeight', 'offsetWidth', 'offsetHeight'] as const) {
    Object.defineProperty(element, property, { configurable: true, value: size });
  }
};

const tap = (surface: HTMLElement, x = 10, y = 10) => {
  fireEvent.pointerDown(surface, { pointerId: 1, pointerType: 'touch', clientX: x, clientY: y });
  fireEvent.pointerUp(surface, { pointerId: 1, pointerType: 'touch', clientX: x, clientY: y });
};

test('wheel zooms in and back out to the minimum scale', () => {
  render(<ZoomHarness />);
  const surface = screen.getByTestId('surface');

  fireEvent.wheel(surface, { deltaY: -120 });
  expect(readTransform(screen.getByTestId('image')).scale).toBeGreaterThan(1);

  fireEvent.wheel(surface, { deltaY: 5000 });
  expect(readTransform(screen.getByTestId('image')).scale).toBe(1);
});

test('double-tap toggles between zoomed in and reset', () => {
  render(<ZoomHarness />);
  const surface = screen.getByTestId('surface');

  tap(surface);
  tap(surface);
  expect(readTransform(screen.getByTestId('image')).scale).toBeCloseTo(2.5);

  tap(surface);
  tap(surface);
  expect(readTransform(screen.getByTestId('image')).scale).toBe(1);
});

test('two-pointer pinch increases the scale', () => {
  render(<ZoomHarness />);
  const surface = screen.getByTestId('surface');

  fireEvent.pointerDown(surface, { pointerId: 1, pointerType: 'touch', clientX: 0, clientY: 0 });
  fireEvent.pointerDown(surface, { pointerId: 2, pointerType: 'touch', clientX: 100, clientY: 0 });
  fireEvent.pointerMove(surface, { pointerId: 1, pointerType: 'touch', clientX: -50, clientY: 0 });
  fireEvent.pointerMove(surface, { pointerId: 2, pointerType: 'touch', clientX: 150, clientY: 0 });

  expect(readTransform(screen.getByTestId('image')).scale).toBeCloseTo(2);
});

test('dragging pans the zoomed image but never past the frame bounds', () => {
  render(<ZoomHarness />);
  const surface = screen.getByTestId('surface');
  const image = screen.getByTestId('image');
  setLayout(surface, 100);
  setLayout(image, 100);

  // Double-tap to 2.5x, then drag far to the right.
  tap(surface);
  tap(surface);
  fireEvent.pointerDown(surface, { pointerId: 1, pointerType: 'mouse', clientX: 0, clientY: 0, button: 0 });
  fireEvent.pointerMove(surface, { pointerId: 1, pointerType: 'mouse', clientX: 500, clientY: 0, button: 0 });
  fireEvent.pointerUp(surface, { pointerId: 1, pointerType: 'mouse', clientX: 500, clientY: 0, button: 0 });

  // (100 * 2.5 - 100) / 2 = 75 is the furthest the image may slide.
  expect(readTransform(image).x).toBe(75);
});

test('consumeGesture reports a pan so a viewer can ignore its trailing click', () => {
  const onClose = vi.fn();
  function BackdropHarness() {
    const { containerRef, handlers, consumeGesture } = useImageZoom();
    return (
      <div
        ref={containerRef}
        {...handlers}
        data-testid="surface"
        onClick={(event) => {
          if (consumeGesture()) return;
          if (event.target !== event.currentTarget) return;
          onClose();
        }}
      >
        <img alt="inner" />
      </div>
    );
  }
  render(<BackdropHarness />);
  const surface = screen.getByTestId('surface');

  // A plain tap on the backdrop closes.
  tap(surface);
  fireEvent.click(surface);
  expect(onClose).toHaveBeenCalledTimes(1);

  // A drag does not, even though it also ends with a click.
  fireEvent.pointerDown(surface, { pointerId: 2, pointerType: 'touch', clientX: 0, clientY: 0 });
  fireEvent.pointerMove(surface, { pointerId: 2, pointerType: 'touch', clientX: 0, clientY: 40 });
  fireEvent.pointerUp(surface, { pointerId: 2, pointerType: 'touch', clientX: 0, clientY: 40 });
  fireEvent.click(surface);
  expect(onClose).toHaveBeenCalledTimes(1);
});
