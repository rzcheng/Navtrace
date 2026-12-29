import type { App, Mounted } from "../core/app.ts";
import { DURATION_US } from "../core/contract.ts";
import { NO_SHIFT, OFFSET_LIMITS, cutOffsets, faultKey } from "./controls-model.ts";
import { el } from "./dom.ts";
import type { DragPart, Fault } from "./timeline-model.ts";
import {
  MAX_OFFSET_M,
  STEP_US,
  assignRows,
  faultLabel,
  faultName,
  faultRange,
  listFaults,
  sameFault,
  shiftFault,
  snap,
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
const EDITOR_GAP_PX = 8;
const HINT_ID = "timeline-fault-hint";

/** The lane of outage and offset blocks, with drag, keyboard and form editing. */
export function mountFaultLane(options: LaneOptions): FaultLane {
  const { app, lane, bands, readOnly } = options;
  let entries: Entry[] = [];
  let scale: TimeScale | null = null;
  let selected: Entry | null = null;
  let drag: Drag | null = null;
  let ignoreClick = false;
  /**
   * The other faults as they were before `entry` moved over any of them, for as
   * long as nothing else is edited. Moving on again gives back what it covered.
   */
  let under: { entry: Entry; others: Fault[]; key: string } | null = null;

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
    const rowCount = Math.max(1, ...rows.map((r) => r + 1));
    lane.style.setProperty("--rows", String(rowCount));
    lane.toggleAttribute("data-stacked", rowCount > 1);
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

  /**
   * Gives one block new values and replays the recording. The simulator applies
   * one offset at a time, so an edited offset replaces others where they
   * overlap, as it does when the controls add one.
   */
  function commit(entry: Entry, next: Fault): void {
    if (under?.entry !== entry || under.key !== faultKey(app.store.get().spec)) {
      under = { entry, others: entries.filter((e) => e !== entry).map((e) => e.fault), key: "" };
    }
    entry.fault = next;
    const others = toSpec(under.others);
    const own = toSpec([next]);
    const kept = next.kind === "offset" ? cutOffsets(others.offsets, next) : others.offsets;
    app.setSpec({ outages: [...others.outages, ...own.outages], offsets: [...kept, ...own.offsets] });
    under.key = faultKey(app.store.get().spec);
    const replaces = next.kind === "offset" && others.offsets.some((o) => o.startUs < next.endUs && next.startUs < o.endUs);
    const text = replaces ? "Replaces the other offset where they overlap." : "";
    if (selected === entry) showNote(text);
    options.announce(faultRange(next));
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
    select(entry);
    if (!sameFault(entry.fault, before)) commit(entry, entry.fault);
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
  const dx = field("timeline-fault-dx", "x offset (m)", { step: 0.5, min: -MAX_OFFSET_M, max: MAX_OFFSET_M, inputmode: "text" });
  const dy = field("timeline-fault-dy", "y offset (m)", { step: 0.5, min: -MAX_OFFSET_M, max: MAX_OFFSET_M, inputmode: "text" });
  const startInput = start.input;
  const note = el("p", { class: "timeline-editor-note", id: "timeline-editor-note", role: "status" });
  for (const { input } of [start, end, dx, dy]) input.setAttribute("aria-describedby", note.id);
  const title = el("h2", { id: "timeline-editor-title" });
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
    note,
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
    const opened = entry !== null && entry !== selected;
    selected = entry;
    if (opened) showNote("");
    for (const e of entries) if (!readOnly) e.node.setAttribute("aria-expanded", String(e === entry));
    if (!entry) {
      if (editor.matches(":popover-open")) editor.hidePopover();
      return;
    }
    entry.node.dataset.selected = "";
    fillEditor();
    if (!editor.matches(":popover-open")) editor.showPopover();
    placeEditor();
    if (opened) keepInView(entry);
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
    const gap = EDITOR_GAP_PX;
    const viewWidth = document.documentElement.clientWidth;
    const left = block.left + block.width / 2 - box.width / 2;
    const header = document.querySelector(".shell-header")?.getBoundingClientRect().bottom ?? 0;
    const lowest = window.innerHeight - box.height - gap;
    // Clear of the whole timeline if there is room, and on a phone at least of
    // the block being edited, as far up over the track as it can go.
    const top =
      [host.top - box.height - gap, host.bottom + gap].find((y) => y >= gap && y <= lowest) ??
      [header + gap, block.top - box.height - gap, block.bottom + gap].find(
        (y) => y >= 0 && y <= lowest && (y + box.height <= block.top || y >= block.bottom),
      ) ??
      Math.max(gap, lowest);
    editor.style.left = `${Math.max(gap, Math.min(viewWidth - box.width - gap, left))}px`;
    editor.style.top = `${top}px`;
  }

  /** On a very short screen, scrolls until the open editor is off its block. */
  function keepInView(entry: Entry): void {
    const block = entry.node.getBoundingClientRect();
    const box = editor.getBoundingClientRect();
    if (box.bottom <= block.top || box.top >= block.bottom) return;
    window.scrollBy({ top: block.bottom + EDITOR_GAP_PX - window.innerHeight, behavior: "instant" });
    placeEditor();
  }

  /** The fault the boxes describe, or why they do not describe one. */
  function readEditor(fault: Fault): { next: Fault } | { refusal: string } {
    const us = (input: HTMLInputElement) => (Number.isFinite(input.valueAsNumber) ? snap(input.valueAsNumber * 1e6) : NaN);
    const [startUs, endUs] = [us(start.input), us(end.input)];
    const inRun = (time: number) => time >= 0 && time <= DURATION_US;
    if (!inRun(startUs) || !inRun(endUs)) return { refusal: `Use a time from 0 to ${toSeconds(DURATION_US)} s.` };
    if (startUs >= endUs) {
      return {
        refusal:
          document.activeElement === end.input
            ? `The end must be after the start (${toSeconds(startUs).toFixed(1)} s).`
            : `The start must be before the end (${toSeconds(endUs).toFixed(1)} s).`,
      };
    }
    if (fault.kind === "outage") return { next: { ...fault, startUs, endUs } };
    const [x, y] = [dx.input.valueAsNumber, dy.input.valueAsNumber];
    const inReach = (meters: number) => Math.abs(meters) <= MAX_OFFSET_M;
    if (!inReach(x) || !inReach(y)) return { refusal: OFFSET_LIMITS };
    if (x === 0 && y === 0) return { refusal: NO_SHIFT };
    return { next: { ...fault, startUs, endUs, dx: x, dy: y } };
  }

  function showNote(text: string, bad?: HTMLInputElement): void {
    note.textContent = text;
    note.toggleAttribute("data-bad", bad !== undefined);
    for (const { input } of [start, end, dx, dy]) input.toggleAttribute("aria-invalid", false);
    bad?.setAttribute("aria-invalid", "true");
    placeEditor();
  }

  // A refused value stays in its box, so the other box can still be corrected.
  editor.addEventListener("change", (event) => {
    if (!selected || !(event.target instanceof HTMLInputElement)) return;
    const { fault } = selected;
    const read = readEditor(fault);
    if ("refusal" in read) return showNote(read.refusal, event.target);
    showNote("");
    if (!sameFault(read.next, fault)) commit(selected, read.next);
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
