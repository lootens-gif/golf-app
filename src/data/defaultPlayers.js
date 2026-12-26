// New players start with blank handicaps on purpose. A sample number looks
// real and silently produces wrong strokes and money. A blank field blocks the
// round until someone enters a real handicap.
export const defaultPlayers = [
  { id: "p1", name: "P1", hcp: "" },
  { id: "p2", name: "P2", hcp: "" },
  { id: "p3", name: "P3", hcp: "" },
  { id: "p4", name: "P4", hcp: "" },
  { id: "p5", name: "P5", hcp: "" },
];
