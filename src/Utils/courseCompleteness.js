// A course can only be scored when every one of its 18 holes has a real par
// and a real handicap. Blank entries ("") are not valid and must not pass.
export function isCourseComplete(course) {
  if (!course?.name) return false;
  for (let i = 0; i < 18; i++) {
    if (!(Number(course.pars?.[i]) > 0)) return false;
    if (!(Number(course.hcp?.[i]) > 0)) return false;
  }
  return true;
}
