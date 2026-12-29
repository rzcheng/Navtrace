import { el } from "./dom.ts";
import { ignoreScrollTouch } from "./touch-range.ts";

interface NumberFieldOptions {
  id: string;
  label: string;
  min: number;
  max: number;
  value: number;
  /** Shown after the box, such as "s" or "m". */
  unit?: string;
  /** Keeps the label for screen readers when the wording around it is enough. */
  hideLabel?: boolean;
  /** Said when the value is refused. */
  help: string;
  check?: (value: number) => boolean;
}

export interface NumberField {
  input: HTMLInputElement;
  label: HTMLLabelElement;
  /** Place this where the refusal text should appear. */
  error: HTMLElement;
  /** The typed value, or null after showing why it was refused. */
  read(): number | null;
  /** Writes a value from elsewhere and clears any refusal. */
  write(value: number): void;
  refuse(message: string): void;
}

/** A number box that explains a bad value instead of quietly changing it. */
export function numberField(options: NumberFieldOptions): NumberField {
  const { id, min, max, help } = options;
  const errorId = `${id}-error`;
  const error = el("p", { id: errorId, class: "controls-error", role: "alert", hidden: true });
  const input = el("input", {
    type: "number",
    id,
    min,
    max,
    // "any" allows every decimal and still steps by 1 from the keyboard.
    step: "any",
    value: options.value,
    // Phone number pads have no minus sign, so signed fields use the full one.
    inputmode: min < 0 ? "text" : "decimal",
    autocomplete: "off",
    "aria-describedby": errorId,
  });
  const label = el(
    "label",
    { for: id, class: options.hideLabel ? "visually-hidden" : undefined },
    options.label,
    options.unit && el("span", { class: "controls-unit" }, ` (${options.unit})`),
  );

  function refuse(message: string): void {
    error.textContent = message;
    error.hidden = message === "";
    if (message) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
  }

  return {
    input,
    label,
    error,
    read() {
      const value = input.valueAsNumber;
      const ok = Number.isFinite(value) && value >= min && value <= max && (options.check?.(value) ?? true);
      refuse(ok ? "" : help);
      return ok ? value : null;
    },
    write(value) {
      input.value = String(value);
      refuse("");
    },
    refuse,
  };
}

export interface NoiseOptions {
  id: string;
  label: string;
  unit: string;
  min: number;
  max: number;
  step: number;
  /** The protocol's own setting, marked under the track. */
  standard: number;
  onChange(value: number): void;
}

export interface NoiseControl {
  node: HTMLElement;
  write(value: number): void;
}

/** Slider and number box for one simulated sensor setting. */
export function noiseControl(options: NoiseOptions): NoiseControl {
  const { id, label, unit, min, max, step, standard } = options;
  let current = standard;
  const field = numberField({
    id,
    label,
    unit,
    min,
    max,
    value: standard,
    help: "",
  });
  field.input.step = String(step);
  const slider = el("input", {
    type: "range",
    class: min < 0 ? "controls-slider controls-signed" : "controls-slider",
    min,
    max,
    step,
    value: standard,
    "aria-label": `${label} slider`,
  });
  const share = (standard - min) / (max - min);
  const node = el(
    "div",
    { class: "controls-noise", style: { "--standard": String(share) } },
    el("div", { class: "controls-noise-head" }, field.label, field.input),
    slider,
    el("div", { class: "controls-standard" }, el("span", {}, `default ${standard}`)),
    field.error,
  );

  function show(value: number): void {
    current = value;
    slider.value = String(value);
    // A signed setting has no natural "amount", so its track stays plain.
    const filled = min < 0 ? 0 : (Math.min(max, Math.max(min, value)) - min) / (max - min);
    slider.style.setProperty("--filled", String(filled));
    slider.setAttribute("aria-valuetext", `${value} ${unit}`);
  }

  ignoreScrollTouch(slider);
  slider.addEventListener("input", () => {
    const value = slider.valueAsNumber;
    show(value);
    field.write(value);
    options.onChange(value);
  });
  field.input.addEventListener("change", () => {
    const value = field.read();
    if (value === null) {
      const positive = min > 0 && !(field.input.valueAsNumber > 0) ? "Noise must be above zero. " : "";
      field.refuse(`${positive}Use a number from ${min} to ${max}. Still running with ${current}.`);
      return;
    }
    show(value);
    options.onChange(value);
  });
  show(standard);

  return {
    node,
    write(value) {
      if (value === current && !field.input.hasAttribute("aria-invalid")) return;
      show(value);
      field.write(value);
    },
  };
}
