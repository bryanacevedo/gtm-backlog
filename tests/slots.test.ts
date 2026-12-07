import { describe, expect, it } from "vitest";
import { slots } from "../src/server/db";

describe("slots", () => {
  it("never runs more than n tasks at once, and runs them all in order", async () => {
    const gate = slots(2);
    let now = 0, peak = 0;
    const order: number[] = [];
    const task = (i: number) => gate(async () => { now++; peak = Math.max(peak, now); await new Promise((r) => setTimeout(r, 5)); order.push(i); now--; return i; });
    expect(await Promise.all([0, 1, 2, 3, 4, 5].map(task))).toEqual([0, 1, 2, 3, 4, 5]);
    expect(peak).toBe(2);
    expect(order).toEqual([0, 1, 2, 3, 4, 5]);
  });
  it("frees the slot when a task fails", async () => {
    const gate = slots(1);
    await expect(gate(async () => { throw new Error("no"); })).rejects.toThrow("no");
    expect(await gate(async () => "next")).toBe("next");
  });
});
