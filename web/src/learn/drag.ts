/** Sideways travel in pixels before a finger counts as dragging. */
const START_PX = 8;

interface SidewaysDrag<T> {
  /** The value to return to if the browser takes the gesture over. */
  read(): T;
  restore(value: T): void;
  apply(event: PointerEvent): void;
}

/**
 * Dragging on a figure that also lies in the way of a scrolling finger. A
 * mouse acts at once. A finger has to move sideways or tap, so a swipe down
 * the page that happens to start here changes nothing. The element needs
 * `touch-action: pan-y`.
 */
export function dragSideways<T>(element: HTMLElement | SVGElement, { read, restore, apply }: SidewaysDrag<T>): void {
  // Both kinds take pointer events; the union only confuses the event types.
  const target = element as HTMLElement;
  let drag: { id: number; x: number; y: number; before: T; moving: boolean } | null = null;

  target.addEventListener("pointerdown", (event: PointerEvent) => {
    if (event.button !== 0 || !event.isPrimary) return;
    const mouse = event.pointerType === "mouse";
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, before: read(), moving: mouse };
    target.setPointerCapture(event.pointerId);
    if (mouse) apply(event);
  });
  target.addEventListener("pointermove", (event: PointerEvent) => {
    if (drag?.id !== event.pointerId) return;
    const across = Math.abs(event.clientX - drag.x);
    if (across >= START_PX && across > Math.abs(event.clientY - drag.y)) drag.moving = true;
    if (drag.moving) apply(event);
  });
  target.addEventListener("pointerup", (event: PointerEvent) => {
    if (drag?.id !== event.pointerId) return;
    const still = Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < START_PX;
    if (!drag.moving && still) apply(event);
    drag = null;
  });
  target.addEventListener("pointercancel", (event: PointerEvent) => {
    if (drag?.id !== event.pointerId) return;
    if (drag.moving) restore(drag.before);
    drag = null;
  });
}
