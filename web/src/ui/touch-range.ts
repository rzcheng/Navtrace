/** Sideways travel in pixels before a finger counts as dragging the thumb. */
const START_PX = 8;

/**
 * Lets a page be scrolled by a finger that lands on a range input. Browsers
 * move the thumb as soon as it is touched, and leave it there when the touch
 * turns out to be a scroll. Here `input` events are held back until the finger
 * has moved sideways or lifted, and a scroll puts the old value back.
 *
 * Call this before adding other `input` listeners to the slider.
 */
export function ignoreScrollTouch(slider: HTMLInputElement): void {
  let touch: { id: number; x: number; y: number; before: string } | null = null;

  const settle = () => {
    if (!touch) return;
    const changed = slider.value !== touch.before;
    touch = null;
    if (changed) slider.dispatchEvent(new Event("input", { bubbles: true }));
  };
  slider.addEventListener(
    "input",
    (event) => {
      if (touch) event.stopImmediatePropagation();
    },
    { capture: true },
  );
  slider.addEventListener("pointerdown", (event) => {
    if (event.pointerType !== "touch" || touch) return;
    touch = { id: event.pointerId, x: event.clientX, y: event.clientY, before: slider.value };
  });
  slider.addEventListener("pointermove", (event) => {
    if (touch?.id !== event.pointerId) return;
    const across = Math.abs(event.clientX - touch.x);
    if (across >= START_PX && across > Math.abs(event.clientY - touch.y)) settle();
  });
  const cancel = () => {
    if (!touch) return;
    slider.value = touch.before;
    touch = null;
  };
  slider.addEventListener("pointerup", (event) => {
    if (touch?.id !== event.pointerId) return;
    // At the end of the page a scroll moves nothing, and still is not a tap.
    if (Math.abs(event.clientY - touch.y) >= 2 * START_PX) cancel();
    else settle();
  });
  slider.addEventListener("pointercancel", (event) => {
    if (touch?.id === event.pointerId) cancel();
  });
}
