import type { App, Mounted } from "../core/app.ts";
import { DURATION_US } from "../core/contract.ts";
import { el } from "./dom.ts";
import type { DragPart, Fault } from "./timeline-model.ts";
import {
  STEP_US,
  assignRows,
  faultLabel,
  faultName,
  faultRange,
  listFaults,
  sameFault,
  shiftFault,
  toSeconds,
  toSpec,
} from "./timeline-model.ts";
import type { TimeScale } from "./timeline-strip.ts";

interface Entry {
  fault: Fault;
  node: HTMLElement;
  label: HTMLElement;
  arrow: HTMLElement;
  /** Matching shaded band behind the decision strips. */
  band: HTMLElement;
  row: number;
}

interface Drag {
  entry: Entry;
  pointerId: number;
  part: DragPart;
  originX: number;
  before: Fault;
  moved: boolean;
}

export interface FaultLane extends Mounted {
  layout(scale: TimeScale): void;
}

interface LaneOptions {
  app: App;
  lane: HTMLElement;
  bands: HTMLElement;
  readOnly: boolean;
  /** Where the editor sits, and what it must stay clear of. */
  host: HTMLElement;
  showTip(text: string, x: number): void;
  hideTip(): void;
  announce(text: string): void;
  focusScrubber(): void;
}

const MIN_BLOCK_PX = 9;
const HINT_ID = "timeline-fault-hint";

/** The lane of outage and offset blocks, with drag, keyboard and form editing. */
export function mountFaultLane(options: LaneOptions): FaultLane {
  const { app, lane, bands, readOnly } = options;
  let entries: Entry[] = [];
  let scale: TimeScale | null = null;
  let selected: Entry | null = null;
  let drag: Drag | null = null;
  let ignoreClick = false;

  const empty = el("p", { class: "timeline-empty" }, "No GPS faults in this run");
  lane.append(empty);
  if (!readOnly) {
    lane.append(
      el(
        "span",
        { id: HINT_ID, class: "visually-hidden" },
        "Press Enter to edit times, left and right arrows to move, Delete to remove.",
      ),
    );
  }

  // ------------------------------------------------------------- the blocks

  function createEntry(fault: Fault): Entry {
    const arrow = el("span", { class: "timeline-fault-arrow", "aria-hidden": "true" }, "\u2192");
    const label = el("span", { class: "timeline-fault-label" });
    const body = el("span", { class: "timeline-fault-body" });
    const node: HTMLElement = readOnly
      ? el("div", { class: "timeline-fault", role: "img" }, body, label)
      : el(
          "button",
          { class: "timeline-fault", type: "button", "aria-haspopup": "dialog", "aria-describedby": HINT_ID },
          body,
          label,
          el("span", { class: "timeline-fault-edge", "data-part": "start" }),
          el("span", { class: "timeline-fault-edge", "data-part": "end" }),
        );
    const entry: Entry = { fault, node, label, arrow, band: el("div", { class: "timeline-band" }), row: 0 };
    if (!readOnly) {
      node.addEventListener("pointerdown", (event) => startDrag(entry, event));
      node.addEventListener("pointermove", moveDrag);
      node.addEventListener("pointerup", (event) => endDrag(event, true));
      node.addEventListener("pointercancel", (event) => endDrag(event, false));
      node.addEventListener("keydown", (event) => onBlockKey(entry, event));
      node.addEventListener("click", (event) => {
        if (ignoreClick) {
          ignoreClick = false;
          return;
        }
        if (selected === entry) select(null);
        else {
          select(entry);
          // Opened from the keyboard: go straight to the first field.
          if (event.detail === 0) startInput.focus();
          else node.focus({ preventScroll: true });
        }
      });
    }
    return entry;
  }

  /** Matches blocks to the spec, keeping the same element for the same fault. */
  function sync(): void {
    const faults = listFaults(app.store.get().spec);
    const spare = [...entries];
    const take = (test: (entry: Entry) => boolean): Entry | undefined => {
      const index = spare.findIndex(test);
      return index < 0 ? undefined : spare.splice(index, 1)[0];
    };
    const focused = document.activeElement;
    const next = faults.map((fault) => take((e) => sameFault(e.fault, fault)) ?? createEntry(fault));
    for (const entry of spare) {
      if (drag?.entry === entry) cancelDrag();
      if (selected === entry) select(null);
      entry.node.remove();
      entry.band.remove();
    }
    const rows = assignRows(faults);
    next.forEach((entry, i) => {
      entry.fault = faults[i]!;
      entry.row = rows[i]!;
      // Only touch the DOM when the order changed: moving a node drops focus.
      if (lane.children[i] !== entry.node) lane.insertBefore(entry.node, lane.children[i] ?? null);
      if (!entry.band.isConnected) bands.append(entry.band);
    });
    entries = next;
    if (focused instanceof HTMLElement && focused !== document.activeElement && lane.contains(focused)) {
      focused.focus({ preventScroll: true });
    }
    lane.style.setProperty("--rows", String(Math.max(1, ...rows.map((r) => r + 1))));
    empty.hidden = entries.length > 0;
    if (scale) placeAll();
    fillEditor();
  }

  function placeAll(): void {
    entries.forEach(place);
    placeEditor();
  }

  function place(entry: Entry): void {
    if (!scale) return;
    const { fault, node, label, arrow, band } = entry;
    const x0 = scale.x(fault.startUs);
    const width = (fault.endUs - fault.startUs) * scale.perUs;
    const shown = Math.max(MIN_BLOCK_PX, width);
    const left = x0 + width / 2 - shown / 2;
    node.style.left = `${left}px`;
    node.style.width = `${shown}px`;
    node.style.setProperty("--row", String(entry.row));
    node.dataset.kind = fault.kind;
    node.toggleAttribute("data-narrow", shown < 48);
    node.title = `${faultLabel(fault)}, ${faultRange(fault)}`;
    node.setAttribute("aria-label", node.title);
    band.dataset.kind = fault.kind;
    band.style.left = `${x0}px`;
    band.style.width = `${width}px`;

    // The arrow points the way the fixes are pushed: +x right, +y up.
    if (fault.kind === "offset") {
      arrow.style.transform = `rotate(${(-Math.atan2(fault.dy, fault.dx) * 180) / Math.PI}deg)`;
    }
    // Use the longest wording that fits inside, else beside the block.
    const setText = (text: string, withArrow: boolean) =>
      label.replaceChildren(...(withArrow && fault.kind === "offset" ? [arrow, text] : [text]));
    const following = entries.filter((e) => e !== entry && e.row === entry.row && e.fault.startUs >= fault.endUs);
    const nextX = Math.min(scale.width, ...following.map((e) => scale!.x(e.fault.startUs) - 6));
    label.dataset.place = "inside";
    for (const [text, where, withArrow] of [
      [faultLabel(fault), "inside", true],
      [faultName(fault), "inside", true],
      [faultLabel(fault), "after", true],
      [faultName(fault), "after", true],
      [faultName(fault), "after", false],
    ] as const) {
      setText(text, withArrow);
      const room = where === "inside" ? shown - 20 : nextX - (left + shown) - 4;
      if (label.offsetWidth <= room) {
        label.dataset.place = where;
        return;
      }
    }
    label.dataset.place = "none";
  }

  // -------------------------------------------------------------- changing

  /** Gives one block new values and replays the recording. */
  function commit(entry: Entry, next: Fault): void {
    entry.fault = next;
    app.setSpec(toSpec(entries.map((e) => e.fault)));
  }

  function remove(entry: Entry): void {
    const index = entries.indexOf(entry);
    const text = `${faultLabel(entry.fault)}, ${faultRange(entry.fault)}, deleted.`;
    select(null);
    app.setSpec(toSpec(entries.filter((e) => e !== entry).map((e) => e.fault)));
    options.announce(text);
    const neighbour = entries[Math.min(index, entries.length - 1)];
    if (neighbour) neighbour.node.focus({ preventScroll: true });
    else options.focusScrubber();
  }

  function onBlockKey(entry: Entry, event: KeyboardEvent): void {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const direction = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
    if (direction !== 0) {
      event.preventDefault();
      const next = shiftFault(entry.fault, "move", direction * (event.shiftKey ? 5 : 1) * STEP_US);
      if (sameFault(next, entry.fault)) return;
      commit(entry, next);
      options.announce(faultRange(next));
    } else if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      remove(entry);
    } else if (event.key === "Escape") {
      if (drag) cancelDrag();
      else select(null);
    }
  }

  function startDrag(entry: Entry, event: PointerEvent): void {
    if (event.button !== 0 || drag) return;
    ignoreClick = false;
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-part]") : null;
    const part = (target?.dataset.part ?? "move") as DragPart;
    drag = { entry, pointerId: event.pointerId, part, originX: event.clientX, before: entry.fault, moved: false };
    entry.node.setPointerCapture(event.pointerId);
  }

  function moveDrag(event: PointerEvent): void {
    if (!drag || event.pointerId !== drag.pointerId || !scale) return;
    const dx = event.clientX - drag.originX;
    if (!drag.moved) {
      // A few pixels of slack, so a click or tap never nudges the block.
      if (Math.abs(dx) < (event.pointerType === "touch" ? 8 : 4)) return;
      drag.moved = true;
      drag.entry.node.dataset.dragging = "";
    }
    const { entry } = drag;
    entry.fault = shiftFault(drag.before, drag.part, dx / scale.perUs);
    place(entry);
    if (selected === entry) fillEditor();
    options.showTip(faultRange(entry.fault), scale.x((entry.fault.startUs + entry.fault.endUs) / 2));
  }

  function endDrag(event: PointerEvent, keep: boolean): void {
    if (!drag || event.pointerId !== drag.pointerId) return;
    if (!keep) return cancelDrag();
    const { entry, before, moved } = drag;
    clearDrag();
    if (!moved) return;
    ignoreClick = true;
    setTimeout(() => (ignoreClick = false), 0);
    if (!sameFault(entry.fault, before)) commit(entry, entry.fault);
    select(entry);
    entry.node.focus({ preventScroll: true });
  }

  function cancelDrag(): void {
    if (!drag) return;
    const { entry, before } = drag;
    entry.fault = before;
    clearDrag();
    place(entry);
    if (selected === entry) fillEditor();
  }

  function clearDrag(): void {
    if (!drag) return;
    delete drag.entry.node.dataset.dragging;
    const { node } = drag.entry;
    if (node.hasPointerCapture(drag.pointerId)) node.releasePointerCapture(drag.pointerId);
    drag = null;
    options.hideTip();
  }

  // -------------------------------------------------------- editor popover

  const field = (id: string, label: string, attributes: Record<string, unknown>) => {
    const input = el("input", { type: "number", id, inputmode: "decimal", ...attributes });
    return { input, node: el("div", { class: "field" }, el("label", { for: id }, label), input) };
  };
  const span = { min: 0, max: toSeconds(DURATION_US), step: toSeconds(STEP_US) };
  const start = field("timeline-fault-start", "Start (s)", span);
  const end = field("timeline-fault-end", "End (s)", span);
  const dx = field("timeline-fault-dx", "x offset (m)", { step: 0.5, min: -100, max: 100, inputmode: "text" });
  const dy = field("timeline-fault-dy", "y offset (m)", { step: 0.5, min: -100, max: 100, inputmode: "text" });
  const startInput = start.input;
  const title = el("h3", { id: "timeline-editor-title" });
  const editor = el(
    "div",
    { class: "timeline-editor", role: "dialog", "aria-labelledby": "timeline-editor-title", popover: "manual" },
    el(
      "div",
      { class: "timeline-editor-head" },
      title,
      el("button", { class: "btn btn-quiet", type: "button", onclick: () => closeEditor() }, "Close"),
    ),
    el("div", { class: "timeline-editor-fields" }, start.node, end.node, dx.node, dy.node),
    el(
      "button",
      { class: "btn", type: "button", onclick: () => selected && remove(selected) },
      "Delete this fault",
    ),
  );
  if (!readOnly) lane.after(editor);

  function closeEditor(): void {
    const node = selected?.node;
    select(null);
    node?.focus({ preventScroll: true });
  }

  function select(entry: Entry | null): void {
    if (selected) delete selected.node.dataset.selected;
    selected = entry;
    for (const e of entries) if (!readOnly) e.node.setAttribute("aria-expanded", String(e === entry));
    if (!entry) {
      if (editor.matches(":popover-open")) editor.hidePopover();
      return;
    }
    entry.node.dataset.selected = "";
    fillEditor();
    if (!editor.matches(":popover-open")) editor.showPopover();
    placeEditor();
  }

  function fillEditor(force = false): void {
    if (!selected) return;
    const { fault } = selected;
    title.textContent = fault.kind === "outage" ? "GPS outage" : `GPS ${faultName(fault).toLowerCase()}`;
    const write = (input: HTMLInputElement, value: string) => {
      // Never overwrite the field someone is typing in.
      if (force || document.activeElement !== input) input.value = value;
    };
    write(start.input, toSeconds(fault.startUs).toFixed(1));
    write(end.input, toSeconds(fault.endUs).toFixed(1));
    dx.node.hidden = dy.node.hidden = fault.kind === "outage";
    if (fault.kind === "offset") {
      write(dx.input, String(fault.dx));
      write(dy.input, String(fault.dy));
    }
  }

  function placeEditor(): void {
    if (!selected || !editor.matches(":popover-open")) return;
    const block = selected.node.getBoundingClientRect();
    const host = options.host.getBoundingClientRect();
    const box = editor.getBoundingClientRect();
    const gap = 8;
    const viewWidth = document.documentElement.clientWidth;
    const left = block.left + block.width / 2 - box.width / 2;
    // Above the timeline if there is room, so the lanes stay in view.
    const above = host.top - box.height - gap;
    const below = Math.min(host.bottom + gap, window.innerHeight - box.height - gap);
    editor.style.left = `${Math.max(gap, Math.min(viewWidth - box.width - gap, left))}px`;
    editor.style.top = `${Math.max(gap, above >= gap ? above : below)}px`;
  }

  editor.addEventListener("change", () => {
    if (!selected) return;
    const { fault } = selected;
    const number = (input: HTMLInputElement, fallback: number) =>
      input.value.trim() !== "" && Number.isFinite(input.valueAsNumber) ? input.valueAsNumber : fallback;
    const startUs = number(start.input, toSeconds(fault.startUs)) * 1e6;
    const endUs = number(end.input, toSeconds(fault.endUs)) * 1e6;
    // Each edge moves on its own and stops one fix short of the other.
    let next = fault;
    if (document.activeElement === end.input) {
      next = shiftFault(next, "end", endUs - next.endUs);
      next = shiftFault(next, "start", startUs - next.startUs);
    } else {
      next = shiftFault(next, "start", startUs - next.startUs);
      next = shiftFault(next, "end", endUs - next.endUs);
    }
    if (next.kind === "offset" && fault.kind === "offset") {
      const limit = (value: number) => Math.min(100, Math.max(-100, value));
      next = { ...next, dx: limit(number(dx.input, fault.dx)), dy: limit(number(dy.input, fault.dy)) };
    }
    if (!sameFault(next, fault)) commit(selected, next);
    fillEditor(true);
  });
  editor.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    closeEditor();
  });

  const onOutside = (event: PointerEvent) => {
    if (!selected || !(event.target instanceof Node)) return;
    if (editor.contains(event.target) || entries.some((e) => e.node.contains(event.target as Node))) return;
    select(null);
  };
  document.addEventListener("pointerdown", onOutside, true);
  window.addEventListener("resize", placeEditor);
  window.addEventListener("scroll", placeEditor, { capture: true, passive: true });

  const stop = app.store.watch((s) => s.spec, sync);

  return {
    layout(next) {
      scale = next;
      placeAll();
    },
    destroy() {
      stop();
      clearDrag();
      document.removeEventListener("pointerdown", onOutside, true);
      window.removeEventListener("resize", placeEditor);
      window.removeEventListener("scroll", placeEditor, { capture: true });
      editor.remove();
    },
  };
}
