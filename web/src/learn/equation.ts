import "../styles/learn.css";
import { el } from "../ui/dom.ts";

/** A quantity, set in italic, with an optional subscript. */
export const sym = (name: string, sub = ""): HTMLElement => el("var", { class: "learn-sym" }, name, sub ? el("sub", {}, sub) : null);

export const sup = (text: string): HTMLElement => el("sup", {}, text);

/** One line of math. Plain strings are operators and stay upright. */
export const formula = (...parts: (Node | string)[]): HTMLElement => el("p", { class: "learn-eq" }, ...parts);

/** What each symbol stands for, one row each. */
export const symbolList = (rows: [symbol: Node, words: Node | string][]): HTMLElement =>
  el("dl", { class: "learn-terms" }, ...rows.map(([symbol, words]) => el("div", {}, el("dt", {}, symbol), el("dd", {}, words))));

/** The one closed drawer a section may have. */
export const drawer = (summary: string, ...children: Node[]): HTMLElement =>
  el("details", { class: "learn-drawer" }, el("summary", {}, summary), ...children);
