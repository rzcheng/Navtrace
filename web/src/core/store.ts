import type { AppState } from "./contract.ts";

type Listener = (state: AppState, previous: AppState) => void;

/** A small observable store. Listeners run synchronously after each change. */
export class Store {
  private state: AppState;
  private listeners = new Set<Listener>();

  constructor(initial: AppState) {
    this.state = initial;
  }

  get(): AppState {
    return this.state;
  }

  set(patch: Partial<AppState>): void {
    const previous = this.state;
    const next = { ...previous, ...patch };
    const changed = (Object.keys(patch) as (keyof AppState)[]).some((k) => previous[k] !== next[k]);
    if (!changed) return;
    this.state = next;
    for (const listener of [...this.listeners]) {
      // One listener may remove another, such as a view that is being replaced.
      if (this.listeners.has(listener)) listener(next, previous);
    }
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Runs `effect` now and again whenever the selected value changes. */
  watch<T>(select: (state: AppState) => T, effect: (value: T, state: AppState) => void): () => void {
    let last = select(this.state);
    effect(last, this.state);
    return this.subscribe((state) => {
      const value = select(state);
      if (Object.is(value, last)) return;
      last = value;
      effect(value, state);
    });
  }
}
