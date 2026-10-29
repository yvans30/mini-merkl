import { describe, it } from "vitest";

describe("computeRewards", () => {
  it.todo("sum of rewards never exceeds the budget (fast-check property)");
  it.todo("a user holding the whole period alone gets floor(budget)");
  it.todo("balance held for half the window earns half the weight");
  it.todo("deltas outside [start,end] are clamped");
});

describe("merkle", () => {
  it.todo("every generated proof verifies against the root");
  it.todo("a tampered amount fails verification");
});

describe("indexer", () => {
  it.todo("re-running the same range does not duplicate logs");
  it.todo("a reorg rolls back and re-indexes the affected blocks");
});
