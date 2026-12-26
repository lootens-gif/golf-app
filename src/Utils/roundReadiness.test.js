import { getSetupProblem, hasHandicap } from "./roundReadiness";
import { getHandicapStrokes } from "../engine/scoringEngine";

const fullCourse = {
  name: "Test",
  pars: Array(18).fill(4),
  hcp: Array.from({ length: 18 }, (_, i) => i + 1),
};
const players = [
  { id: "p1", name: "Jon", hcp: 11 },
  { id: "p2", name: "Stan", hcp: 24 },
  { id: "p3", name: "John", hcp: 20 },
  { id: "p4", name: "Louis", hcp: 18 },
];

describe("round readiness", () => {
  test("a course is required", () => {
    expect(getSetupProblem(null, players, "4p")).toMatch(/Select a course/);
  });

  test("a blank handicap blocks the round, and blank is not zero", () => {
    const blank = players.map((p) => (p.id === "p2" ? { ...p, hcp: "" } : p));
    expect(hasHandicap(blank[1])).toBe(false);
    expect(getSetupProblem(fullCourse, blank, "4p")).toMatch(/Stan/);
  });

  test("zero is a real handicap and passes", () => {
    const withZero = players.map((p) => (p.id === "p1" ? { ...p, hcp: 0 } : p));
    expect(getSetupProblem(fullCourse, withZero, "4p")).toBeNull();
  });

  test("a complete setup is ready", () => {
    expect(getSetupProblem(fullCourse, players, "4p")).toBeNull();
  });

  test("a course with no stroke index gives 0 strokes, never 18", () => {
    const noIndex = { pars: Array(18).fill(4), hcp: Array(18).fill("") };
    const total = players.map((p) =>
      Array.from({ length: 18 }, (_, h) => getHandicapStrokes(p.id, h + 1, players, noIndex, "relative", false))
        .reduce((a, b) => a + b, 0)
    );
    expect(total).toEqual([0, 0, 0, 0]);
  });
});
