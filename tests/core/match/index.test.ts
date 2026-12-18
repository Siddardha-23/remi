import { describe, it, expect } from "vitest";
import { matchTask, type OpenTask } from "../../../src/core/match/index";

const tasks: OpenTask[] = [
  { id: "t1", title: "pay electricity bill" },
  { id: "t2", title: "pay water bill" },
  { id: "t3", title: "call the dentist" },
];

describe("matchTask", () => {
  it("resolves a button payload id to exactly one task", () => {
    const r = matchTask({ buttonTaskId: "t2" }, tasks);
    expect(r).toEqual({ kind: "one", task: tasks[1] });
  });

  it("falls through a stale button id to text match", () => {
    const r = matchTask({ buttonTaskId: "gone", text: "dentist" }, tasks);
    expect(r).toEqual({ kind: "one", task: tasks[2] });
  });

  it("resolves a replied-to task id", () => {
    const r = matchTask({ repliedTaskId: "t3" }, tasks);
    expect(r).toEqual({ kind: "one", task: tasks[2] });
  });

  it("prefers button over replied-to", () => {
    const r = matchTask({ buttonTaskId: "t1", repliedTaskId: "t3" }, tasks);
    expect(r).toEqual({ kind: "one", task: tasks[0] });
  });

  it("returns a unique keyword match", () => {
    const r = matchTask({ text: "electricity" }, tasks);
    expect(r).toEqual({ kind: "one", task: tasks[0] });
  });

  it("returns both candidates ranked for a two-candidate keyword", () => {
    const r = matchTask({ text: "pay the bill" }, tasks);
    expect(r.kind).toBe("many");
    if (r.kind === "many") {
      const ids = r.candidates.map((t) => t.id).sort();
      expect(ids).toEqual(["t1", "t2"]);
    }
  });

  it("returns none when nothing matches", () => {
    expect(matchTask({ text: "buy groceries" }, tasks)).toEqual({ kind: "none" });
  });

  it("returns none with no signal at all", () => {
    expect(matchTask({}, tasks)).toEqual({ kind: "none" });
  });
});
