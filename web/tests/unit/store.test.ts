import { expect, it } from "vitest";
import type { AppState } from "../../src/core/contract.ts";
import { Store } from "../../src/core/store.ts";

it("does not call a listener that an earlier one removed", () => {
  const store = new Store({ timeS: 0 } as AppState);
  const heard: string[] = [];
  store.subscribe(() => {
    heard.push("first");
    stop();
  });
  const stop = store.subscribe(() => heard.push("removed"));
  store.set({ timeS: 1 });
  store.set({ timeS: 1 });
  expect(heard).toEqual(["first"]);
});
