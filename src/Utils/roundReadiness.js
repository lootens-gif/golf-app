import { isCourseComplete } from "./courseCompleteness";
import { getActivePlayers } from "../engine/scoringEngine";

// A handicap is set when it is a real number. Blank is NOT set, and blank must
// never be treated as 0. (0 is a valid handicap for a scratch golfer.)
export function hasHandicap(player) {
  return !!player && player.hcp !== "" && player.hcp != null && Number.isFinite(Number(player.hcp));
}

// The first reason a round can't be set up, or null when it's ready.
// Used by Start Round and the dots preview, so strokes never show from bad data.
export function getSetupProblem(course, allPlayers, mode) {
  if (!isCourseComplete(course)) {
    return "Select a course with a par and handicap for all 18 holes first.";
  }
  const missing = getActivePlayers(allPlayers, mode)
    .filter((p) => !hasHandicap(p))
    .map((p) => p.name || "Unnamed player");
  if (missing.length > 0) {
    return `Enter a handicap for: ${missing.join(", ")}. (0 is a valid handicap.)`;
  }
  return null;
}
