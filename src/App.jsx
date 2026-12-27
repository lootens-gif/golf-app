import { useEffect, useMemo, useState, useRef, useCallback } from "react";
import { defaultPlayers } from "./data/defaultPlayers";
import {
  getActivePlayers,
  getHandicapStrokes,
  getSpreadHandicapStrokes,
  buildCustomSegmentStrokesFn,
  computeHoleResult,
  playIndividualMatch,
  playIndividualPressMatch,
  playTeamMatch,
  buildLeaderboard,
  playPressMatch,
  scoreRound,
  buildBirdieResults,
  getNinePointPlayerIds,
  NINE_POINT_SCALES,
  settleSkinsRound,
  getBestBallDisplay,
  formatScoreWithStrokeDots,
  formatMatchPlayRunning,
  computeWolfRoundResult,
  getWolfHoleNarrative,
} from "./engine/scoringEngine";
import ScoresGrid from "./components/ScoresGrid";
import { formatPressDetail } from "./components/AuditTrail";
import ScoreEntryCard from "./components/live/ScoreEntryCard";
import WolfHoleCard, { getWolfFormat, isWolfHoleConfirmed } from "./components/live/WolfHoleCard";
import TeamPressHoleCard from "./components/live/TeamPressHoleCard";
import LiveMatchStatus from "./components/live/LiveMatchStatus";
import VegasWheelShadow from "./components/VegasWheelShadow";
import SetupScreen from "./screens/SetupScreen";
import ResultsScreen from "./screens/ResultsScreen";
import HoleResultCard from "./components/live/HoleResultCard";
import JoinRound from "./JoinRound";
import BugReportModal from "./BugReportModal";
import QAScreen from "./QAScreen";
import RoundPreview from "./components/RoundPreview";
import HistoryScreen from "./screens/HistoryScreen";
import AdminScreen from "./screens/AdminScreen";
import TripScreen from "./screens/TripScreen";
import { getSetupProblem } from "./Utils/roundReadiness";
import {generateRoundCode, generateUniqueRoundCode, unsubscribeFromRound, fetchRound, getDeviceId, fetchRecentRounds, shareRoundWithDevice, saveRoundToStats, fetchStatsRounds, saveCourseToLibrary, searchCourses, saveTemplate, fetchMyTemplates, searchTemplates, incrementTemplateUse, deleteTemplate, checkCourseExists, updateCourseInLibrary, deleteCourseFromLibrary, incrementCourseUse, logIncompleteRoundCompletion, saveRoundRevision, getRememberedUpdatedAt, rememberUpdatedAt } from "./lib/roundSync";
const STORAGE_KEY = "golf-betting-round-setup-v6";
const LAST_ROUND_KEY = "golf-betting-last-round-v1";
const AUTO_ROUND_KEY = "golf-betting-auto-round-v1";
// The round code this phone was attached to by Join or Admin Join (not one it
// started itself). Start Round never silently resumes one of these.
const ATTACHED_ROUND_KEY = "golf-betting-attached-round-v1";
const ROUND_CODE_KEY = "golf-betting-round-code-v1";
const SAVED_ROUNDS_KEY = "golf-betting-saved-rounds-v1";
const LAST_NINE_POINT_PLAYERS_KEY = "golf-betting-last-nine-point-players-v1";
// Sep 2026: generalized so 12/20-Point also remember their last pick when
// chosen from an excess pool, not just the original 3-player 9-Point case.
function lastPointsPlayersKey(requiredCount) {
  return requiredCount === 3 ? LAST_NINE_POINT_PLAYERS_KEY : `golf-betting-last-points-players-${requiredCount}-v1`;
}
// CRITICAL_GUARDS.md Guard #41: a completed round (lastHoleSaved >= 18)
// that hasn't been touched in this many hours is treated as "stale" on
// mount — gated behind an explicit acknowledgment instead of silently
// landing the device on Live/Results as if it were current. 24h was
// chosen deliberately: same-day/next-morning score-fix revisits (the
// intentional post-completion-fix workflow) stay frictionless, while a
// device reopened days later (the round-9194 incident) gets caught. See
// getStaleCompletedRoundInfo() below.
const STALE_ROUND_HOURS = 24;

function safeReadJsonStorage(key, fallbackValue = null) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallbackValue;
    const parsed = JSON.parse(raw);
    return parsed ?? fallbackValue;
  } catch (error) {
    console.error(`Bad localStorage data for ${key}:`, error);
    try {
      localStorage.removeItem(key);
    } catch (removeError) {
      console.error(`Could not remove bad localStorage data for ${key}:`, removeError);
    }
    return fallbackValue;
  }
}

function safeWriteJsonStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (error) {
    console.error(`Could not write localStorage data for ${key}:`, error);
    return false;
  }
}

/**
 * Merges specific known-fresh fields onto whatever's ALREADY stored,
 * instead of rebuilding the entire snapshot from React closure state and
 * overwriting everything. This is the actual fix for a real, confirmed
 * regression: onSaveHole/setScore/updateWolfHole each independently called
 * buildCurrentRoundSnapshot() to do their own direct write — but that
 * function reads its OWN closure over things like `scores`, which can be
 * one render behind the very latest change during fast back-to-back
 * entry. Whichever write landed last would silently overwrite and REGRESS
 * data an earlier write had already correctly saved — the exact opposite
 * of what the direct-write fixes were built to prevent. Merging onto the
 * existing stored value instead means we only ever move forward, never
 * backward, regardless of any single closure being briefly stale.
 *
 * fallbackFullSnapshotFn is only used the very first time — if nothing
 * usable is in storage yet (a brand new round), there's nothing to merge
 * onto, so we fall back to a full snapshot just this once to establish
 * a real baseline.
 */
function safeMergeWriteJsonStorage(key, overrides, fallbackFullSnapshotFn) {
  const existing = safeReadJsonStorage(key, null);
  const base = isUsableRoundSnapshot(existing) ? existing : fallbackFullSnapshotFn();
  return safeWriteJsonStorage(key, { ...base, ...overrides });
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isUsableRoundSnapshot(value) {
  return (
    isPlainObject(value) &&
    Array.isArray(value.allPlayers) &&
    isPlainObject(value.course) &&
    isPlainObject(value.scores) &&
    Array.isArray(value.teamGames) &&
    Array.isArray(value.matches)
  );
}

// CRITICAL_GUARDS.md Guard #41: returns null if `snapshot` isn't a
// completed-and-stale round, otherwise { hoursSince, completedAt }.
// Prefers the snapshot's own `completedAt` (stamped locally the instant a
// round reaches hole 18 — see the onSaveHole handler); falls back to the
// Supabase row's `updated_at` for rounds completed before this field
// existed, or completed on a different device than the one restoring.
// Deliberately returns null (no gate) when neither timestamp is available
// rather than guessing — false positives here block a legitimate
// score-fix workflow, which is worse than an occasional missed stale case.
export function getStaleCompletedRoundInfo(snapshot, remoteUpdatedAt) {
  if (!snapshot || (snapshot.lastHoleSaved ?? -1) < 18) return null;
  const ts = snapshot.completedAt || remoteUpdatedAt;
  if (!ts) return null;
  const hoursSince = (Date.now() - new Date(ts).getTime()) / (1000 * 60 * 60);
  if (!Number.isFinite(hoursSince) || hoursSince < STALE_ROUND_HOURS) return null;
  return { hoursSince, completedAt: ts };
}

// CRITICAL_GUARDS.md Guard #42: true when `savedSnapshot` (the persisted
// AUTO_ROUND_KEY blob for whatever round is currently loaded) still
// represents the SAME format the person has configured right now in
// Setup. Used by startRound()'s "round already complete, go back to Live"
// shortcut — that shortcut is only safe to take if nothing about the
// round's format actually changed since it finished. If it has (Press ->
// Wolf, team game toggled off, etc.), the completed round's leftover
// scores/wolfHoles must NOT be treated as "this round, continue viewing
// it" — they belong to a different round entirely.
export function isSameRoundFormat(savedSnapshot, currentTeamGameFormat, currentEnableTeamGame) {
  if (!savedSnapshot) return false;
  return (
    savedSnapshot.teamGameFormat === currentTeamGameFormat &&
    !!savedSnapshot.enableTeamGame === !!currentEnableTeamGame
  );
}

// Safely get net units from a team game matchup result (handles both press array and non-press object)
function getMatchUnits(result) {
  if (Array.isArray(result)) {
    return result.reduce((sum, item) => {
      const score = Number(item.score || 0);
      if (score > 0) return sum + 1;
      if (score < 0) return sum - 1;
      return sum;
    }, 0);
  }
  if (result && typeof result === "object") {
    const total = Number(result.total || 0);
    return total > 0 ? 1 : total < 0 ? -1 : 0;
  }
  return 0;
}

// Shared by both "Round Match Status" (always visible) and
// HoleResultCard's "See full detail" expand (Aug 2026) — one real
// implementation of "how do we display a team matchup's current
// status per format," not two separate copies that could drift apart
// from each other, matching the exact concern raised about the
// Scoring screen becoming a duplicate of Results.
function renderTeamMatchupStatus(matchup, teamAName, teamBName, key, segmentStart, segmentEnd, scores) {
  // CONFIRMED REAL GAP (Aug 2026): a segment only failed to render
  // entirely when teams hadn't been selected yet — but teams are
  // commonly pre-selected for every segment during Setup, before any
  // of those holes are actually played. That segment would then still
  // render, showing a misleading "Even" (0) rather than genuinely
  // reflecting that nothing has happened in it yet. Same "N/A, not
  // Tied" distinction already established for Long/Short — a segment
  // with no scores yet is not the same thing as one that's actually
  // being played and currently even.
  if (segmentStart != null && segmentEnd != null && scores) {
    let hasAnyScore = false;
    for (let h = segmentStart; h <= segmentEnd; h++) {
      if (scores[h] && Object.keys(scores[h]).length > 0) { hasAnyScore = true; break; }
    }
    if (!hasAnyScore) {
      return (
        <div key={key} style={{ display: "flex", justifyContent: "space-between", marginBottom: 6, color: "#6b7280", fontSize: 13 }}>
          <span>{teamAName} vs {teamBName}</span>
          <span>N/A</span>
        </div>
      );
    }
  }

  const col = (v) => v > 0 ? "#137333" : v < 0 ? "#b3261e" : "#6b7280";
  const result = matchup.result;
  const isMatchPlayOrStroke = result?.type === "match_fbt" || result?.type === "stroke";
  const isLongShortResult = result?.type === "longshort";
  const isPress = Array.isArray(result);

  const netUnits = getMatchUnits(result);
  const betScores = isPress ? result.map(bet => Number(bet.score || 0)) : [];
  const color = col(netUnits);
  const netLabel = netUnits > 0 ? `+${netUnits}` : `${netUnits}`;
  const pressStr = betScores.map(s => s > 0 ? `+${s}` : `${s}`).join("/");

  if (isMatchPlayOrStroke) {
    return (
      <div key={key} style={{ marginBottom: 6, fontSize: 13 }}>
        <div style={{ fontWeight: 600, marginBottom: 2 }}>{teamAName} vs {teamBName}</div>
        {(result.segments || []).map(seg => (
          <div key={seg.key} style={{ display: "flex", justifyContent: "space-between", color: col(seg.units ?? seg.dollars) }}>
            <span>{seg.label}</span>
            <span>{seg.resultLabel || (seg.aTotal != null ? `${seg.aTotal} - ${seg.bTotal}` : "—")}</span>
          </div>
        ))}
      </div>
    );
  }

  if (isLongShortResult) {
    return (
      <div key={key} style={{ marginBottom: 6, fontSize: 13 }}>
        <div style={{ fontWeight: 600, marginBottom: 2 }}>{teamAName} vs {teamBName}</div>
        <div style={{ display: "flex", justifyContent: "space-between", color: col(result.long || 0) }}>
          <span>Long</span><span>{result.longLabel || "Tied"}</span>
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", color: col(result.short || 0) }}>
          <span>Short</span><span>{result.shortLabel || "N/A"}</span>
        </div>
      </div>
    );
  }

  if (!isPress && result?.type === "standard") {
    return (
      <div key={key} style={{ display: "flex", justifyContent: "space-between", marginBottom: 6, color: col(result.total || 0), fontSize: 13 }}>
        <span>{teamAName} vs {teamBName}</span>
        <span>{result.label || "Even"}</span>
      </div>
    );
  }

  return (
    <div key={key} style={{
      display: "flex",
      justifyContent: "space-between",
      alignItems: "center",
      marginBottom: 6,
      color,
      fontSize: 13,
    }}>
      <span>{teamAName} {netLabel} vs {teamBName}</span>
      <span style={{ fontSize: 11, fontFamily: "monospace", marginLeft: 8, whiteSpace: "nowrap" }}>
        {pressStr}
      </span>
    </div>
  );
}

// "Option B" from the Aug 2026 mockup discussion — gross scores with
// dots plus a running status row matching the actual game format, for
// a recent window of holes, not the full round. Genuinely different
// information than "Round Match Status" (a snapshot of where things
// stand right now) or the full Results scorecard (every hole, every
// row) — this is the recent history leading up to right now, compact
// enough for a live glance.
//
// Reuses the same functions the Results screen's own scorecard and
// Press detail already rely on (computeHoleResult,
// formatScoreWithStrokeDots, formatMatchPlayRunning,
// getBetStatusesForHole, formatPressDetail) rather than a fourth
// reimplementation of any of this math.
//
// Confirmed per-format behavior (Aug 2026, after the first version was
// found to be an oversimplified Front/Back split that didn't actually
// hold for every format):
// - Press: reuses the same bet-status/press-detail functions Results
//   already uses — no separate reimplementation.
// - Match Play / Stroke: only shows segments actually enabled
//   (matchPlayFront/Back/Total, strokeFront/Back/Total) — a Total-only
//   config never shows a fabricated "Front" row. When Front and/or Back
//   are enabled, holes shown follow the current 9-hole half; if only
//   Total is enabled, falls back to the most recent window since there's
//   no real half boundary to anchor to.
// - Long/Short: Short's real start is whichever hole longDecidedOn
//   actually lands on (mathematically never earlier than hole 10 in an
//   18-hole match — the earliest possible closeout is 10&8) — never a
//   fixed hole-10 assumption.
// - Net Holes: continuous, no segment concept at all, capped to the
//   most recent 9 holes so the table doesn't grow unbounded by hole 15.
function buildHoleResultSubset(matchup, teamA, teamB, lastHoleSaved, players, course, scores, handicapMode, getHandicapStrokesFn, noPar3TeamGame, segmentStart) {
  if (!lastHoleSaved) return null;
  const result = matchup.result;
  const isPress = Array.isArray(result);

  const scoreArgs = (id, hole) => formatScoreWithStrokeDots(id, hole, players, course, scores, handicapMode, getHandicapStrokesFn, !!noPar3TeamGame);

  // Press — reuse the existing, already-correct bet-status logic
  // directly, not a new implementation of the same math. Confirmed
  // real bug (Aug 2026): this previously used a generic "last 9
  // holes" fallback window instead of the actual segment boundary — on
  // hole 8 of a 6/6/6 setup (segment 2 genuinely starts at hole 7), it
  // incorrectly showed holes 1-8, the whole round so far, instead of
  // just holes 7-8, the current segment. segmentStart is now the real
  // boundary from getTeamGameRange, not a guess.
  //
  // CONFIRMED REAL BUG (Aug 2026): runningColor was hardcoded to grey
  // here and never actually computed — every hole showed no color at
  // all regardless of the real net status, while Match Play's
  // equivalent row (built correctly from the start) showed real red/
  // green. Now sums each bet's sign per hole, same net-status
  // convention as getMatchUnits, just computed at each hole instead of
  // only the final total.
  if (isPress) {
    const start = segmentStart ?? Math.max(1, lastHoleSaved - 8);
    const holes = [];
    for (let h = start; h <= lastHoleSaved; h++) holes.push(h);
    const rows = holes.map(hole => {
      const betStatuses = getBetStatusesForHole(result, hole);
      const netUnits = betStatuses.reduce((sum, v) => sum + (v > 0 ? 1 : v < 0 ? -1 : 0), 0);
      return {
        hole,
        teamAScores: teamA.filter(Boolean).map(id => scoreArgs(id, hole)),
        teamBScores: teamB.filter(Boolean).map(id => scoreArgs(id, hole)),
        runningLabel: formatPressDetail(betStatuses),
        runningColor: netUnits > 0 ? "#137333" : netUnits < 0 ? "#b3261e" : "#6b7280",
      };
    });
    return { halfLabel: "Press", rows };
  }

  const buildRunningRows = (holes, isMatchPlayLike) => {
    let running = 0;
    return holes.map(hole => {
      const holeResult = computeHoleResult({ hole, teamA, teamB, players, course, scores, handicapMode, getHandicapStrokesFn, noPar3Strokes: !!noPar3TeamGame });
      if (holeResult != null) running += holeResult;
      const runningLabel = isMatchPlayLike
        ? formatMatchPlayRunning(running).label
        : (running === 0 ? "Even" : running > 0 ? `+${running}` : `${running}`);
      return {
        hole,
        teamAScores: teamA.filter(Boolean).map(id => scoreArgs(id, hole)),
        teamBScores: teamB.filter(Boolean).map(id => scoreArgs(id, hole)),
        runningLabel,
        runningColor: running > 0 ? "#137333" : running < 0 ? "#b3261e" : "#6b7280",
      };
    });
  };

  // Long/Short — Short's real start is longDecidedOn, wherever it
  // actually falls, never assumed to be hole 10.
  if (result?.type === "longshort") {
    const longDecidedOn = result.longDecidedOn;
    const shortStarted = longDecidedOn != null && lastHoleSaved > longDecidedOn;
    if (shortStarted) {
      const holes = [];
      for (let h = longDecidedOn + 1; h <= lastHoleSaved; h++) holes.push(h);
      return { halfLabel: "Short", rows: buildRunningRows(holes, true) };
    }
    const holes = [];
    for (let h = (segmentStart ?? 1); h <= lastHoleSaved; h++) holes.push(h);
    return { halfLabel: "Long", rows: buildRunningRows(holes, true) };
  }

  // Match Play / Stroke — only show a half-split if Front/Back are
  // actually enabled; a Total-only setup falls back to a recent window
  // since there's no real segment boundary to anchor to.
  if (result?.type === "match_fbt" || result?.type === "stroke") {
    const segments = result.segments || [];
    const hasFrontBack = segments.some(s => s.key === "front" || s.key === "back");
    if (hasFrontBack) {
      const halfStart = lastHoleSaved <= 9 ? 1 : 10;
      const holes = [];
      for (let h = halfStart; h <= lastHoleSaved; h++) holes.push(h);
      return { halfLabel: halfStart === 1 ? "Front" : "Back", rows: buildRunningRows(holes, result.type === "match_fbt") };
    }
    // Total-only config (no Front/Back split) — real segment boundary
    // when known (handles a custom-length Press-style segment too, not
    // just 6/6/6 or 9/9), otherwise the same recent-window fallback.
    const start = segmentStart ?? Math.max(1, lastHoleSaved - 8);
    const holes = [];
    for (let h = start; h <= lastHoleSaved; h++) holes.push(h);
    return { halfLabel: "Total", rows: buildRunningRows(holes, result.type === "match_fbt") };
  }

  // Net Holes — continuous, no segment concept of its own, but still
  // respects the real segment boundary when this game has one (custom
  // Press-style length included), rather than an arbitrary window.
  const start = segmentStart ?? Math.max(1, lastHoleSaved - 8);
  const holes = [];
  for (let h = start; h <= lastHoleSaved; h++) holes.push(h);
  return { halfLabel: "Net Holes", rows: buildRunningRows(holes, false) };
}

function createDefaultCourse() {
  return {
    name: "",
    pars: Array(18).fill(""),
    hcp: Array(18).fill(""),
  };
}

function createDefaultAllPlayers() {
  return defaultPlayers.map((player) => ({ ...player }));
}

function getTeamGameRange(teamGames, index) {
  if (!teamGames || !teamGames[index]) return { start: 1, end: 6 };
  const baseStart = Number(teamGames[0]?.startHole) || 1;
  const start =
    teamGames.slice(0, index).reduce((sum, game) => sum + (game.holes || 6), 0) + baseStart;
  const end = start + (teamGames[index].holes || 6) - 1;
  return { start, end };
}





function formatTeamHoleResult(result, teamAName, teamBName) {
  const teamAAbbrev = teamAName
    .split(" / ")
    .map((name) => name[0])
    .join("/");

  const teamBAbbrev = teamBName
    .split(" / ")
    .map((name) => name[0])
    .join("/");

  if (result > 0) return teamAAbbrev;
  if (result < 0) return teamBAbbrev;
  if (result === 0) return "Push";
  return "-";
}

function formatRunningUnits(value) {
  const units = Number(value || 0);

  if (units > 0) return `+${units}`;
  if (units < 0) return `${units}`;
  return "Even";
}

// CONFIRMED REAL BUG (Aug 2026): this local copy was missing the
// "-1" adjustment AuditTrail.jsx's version has, and the "if (hole <
// startHole) return 0" branch that goes with it. That adjustment
// exists specifically so a press triggered right on a segment's last
// hole still shows its trailing zero — verbally announced ("2, 1, 0")
// even though the press has no hole left to actually play within that
// segment. Two copies of the same function had drifted apart; this one
// silently dropped that zero while AuditTrail.jsx's correctly showed
// it, which is why the same press could look different depending on
// which screen displayed it. Reconciled to match the correct version.
function getBetStatusesForHole(bets = [], hole) {
  return bets
    .filter((bet) => {
      const startHole = Number(bet.startHole || 0);
      // Manual presses are called during the hole they cover: no trailing 0.
      if (bet.manual) return startHole && hole >= startHole;
      return startHole && hole >= startHole - 1;
    })
    .map((bet) => {
      const startHole = Number(bet.startHole || 0);
      if (hole < startHole) {
        return 0;
      }
      const resultsThroughHole = (bet.history || []).slice(
        0,
        hole - startHole + 1
      );

      return resultsThroughHole.reduce(
        (sum, value) => sum + Number(value || 0),
        0
      );
    });
}

function getNetActiveBetCountForHole(bets = [], hole) {
  return getBetStatusesForHole(bets, hole).reduce((total, status) => {
    if (status > 0) return total + 1;
    if (status < 0) return total - 1;
    return total;
  }, 0);
}

function CompletedTeamGameScorecard({
  start,
  end,
  matchup,
  teamA,
  teamB,
  teamAName,
  teamBName,
  players,
  course,
  scores,
  handicapMode,
  getHandicapStrokesFn,
  noPar3Strokes = false,
}) {
  const holes = Array.from(
    { length: Number(end || 0) - Number(start || 0) + 1 },
    (_, i) => Number(start) + i
  );

  const rows = holes.map((hole) => {
    const holeResult = computeHoleResult({
      hole,
      teamA,
      teamB,
      players,
      course,
      scores,
      handicapMode,
      getHandicapStrokesFn,
      noPar3Strokes,
    });
    const runningValue = getNetActiveBetCountForHole(Array.isArray(matchup?.result) ? matchup.result : [], hole);

    return {
      hole,
      teamAValue: getBestBallDisplay(teamA, hole, players, course, scores, handicapMode, getHandicapStrokesFn, noPar3Strokes),
      teamBValue: getBestBallDisplay(teamB, hole, players, course, scores, handicapMode, getHandicapStrokesFn, noPar3Strokes),
      result: formatTeamHoleResult(holeResult, teamAName, teamBName),
      running: formatRunningUnits(runningValue),
      resultValue: holeResult,
      runningValue,
    };
  });

  const cellStyle = {
    border: "1px solid #ddd",
    padding: "5px 4px",
    textAlign: "center",
    minWidth: 44,
    fontSize: 11,
    whiteSpace: "nowrap",
  };

  const labelCellStyle = {
    ...cellStyle,
    background: "#fff",
    textAlign: "left",
    minWidth: 86,
    fontWeight: 700,
  };

  return (
    <div
      style={{
        border: "1px solid #ddd",
        borderRadius: 6,
        marginTop: 10,
        marginBottom: 10,
        overflowX: "auto",
      }}
    >
      <div style={{ padding: 8, fontSize: 13, background: "#f7f7f7" }}>
        <strong>Scorecard View</strong>
        <div style={{ fontSize: 12, color: "#555", marginTop: 2 }}>
          Gross score shown. Dot means stroke received.
        </div>
      </div>

      <table style={{ borderCollapse: "collapse", width: "100%" }}>
        <tbody>
          <tr>
            <td style={labelCellStyle}>Hole</td>
            {rows.map((row) => (
              <td key={`hole-${row.hole}`} style={cellStyle}>
                {row.hole}
              </td>
            ))}
          </tr>

          <tr>
            <td style={labelCellStyle}>{teamAName}</td>
            {rows.map((row) => (
              <td key={`team-a-${row.hole}`} style={cellStyle}>
                {row.teamAValue}
              </td>
            ))}
          </tr>

          <tr>
            <td style={labelCellStyle}>{teamBName}</td>
            {rows.map((row) => (
              <td key={`team-b-${row.hole}`} style={cellStyle}>
                {row.teamBValue}
              </td>
            ))}
          </tr>

          <tr>
  <td style={labelCellStyle}>Result</td>
  {rows.map((row) => (
    <td
      key={`result-${row.hole}`}
      style={{
        ...cellStyle,
        background:
          row.resultValue > 0
            ? "#e6f4ea"
            : row.resultValue < 0
              ? "#fde8e8"
              : "#f3f4f6",
        fontWeight: 700,
      }}
    >
      {row.result}
    </td>
  ))}
</tr>

        <tr>
  <td style={labelCellStyle}>Running</td>
  {rows.map((row) => (
    <td
      key={`running-${row.hole}`}
      style={{
        ...cellStyle,
        color:
          row.runningValue > 0
            ? "#137333"
            : row.runningValue < 0
              ? "#b3261e"
              : "#555",
        fontWeight: 700,
      }}
    >
      {row.running}
    </td>
  ))}
</tr>  
        </tbody>
      </table>
    </div>
  );
}

function createId(prefix = "id") {
  if (window.crypto?.randomUUID) {
    return window.crypto.randomUUID();
  }

  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function createEmptyRound() {
  return {
    id: createId("round"),
    date: new Date().toISOString(),
    players: [],
    mainGame: null,
    sideMatches: [],
    holeScores: {},
    results: {
      mainGameResult: null,
      sideMatchResults: [],
      sideBetResults: [],
      playerLedger: [],
      tabs: [],
    },
  };
}

export default function App() {
  const [mode, setMode] = useState("5p");
  const [allPlayers, setAllPlayers] = useState(createDefaultAllPlayers());
  const [course, setCourse] = useState(createDefaultCourse());
  const [scores, setScores] = useState({});
  const [handicapMode, setHandicapMode] = useState("relative");
  // Group Handicap Mode override (Aug 2026) — the vast majority of
  // rounds want one handicapMode for everything, so this stays off by
  // default, changing nothing. When on, Team Games and 9-Point (which
  // is functionally the Team Game for 3-player mode, not a separate
  // third category) use groupHandicapMode instead of the main toggle;
  // 1v1 always keeps using the main toggle directly, untouched either
  // way.
  const [groupHandicapOverride, setGroupHandicapOverride] = useState(false);
  const [groupHandicapMode, setGroupHandicapMode] = useState("relative");
  const [handicapDistribution, setHandicapDistribution] = useState("standard");
  // Custom segment strokes (Aug 2026) — a flat, manually-chosen number
  // per player, applied identically to every 6-hole segment. Only
  // meaningful when handicapDistribution === "custom". Keyed by
  // playerId, value is the flat stroke count for that player.
  const [customSegmentStrokes, setCustomSegmentStrokes] = useState({});
  const [matches, setMatches] = useState([]);
  const [savedRoundName, setSavedRoundName] = useState("");
  const [savedRounds, setSavedRounds] = useState([]);
  const [selectedSavedRoundId, setSelectedSavedRoundId] = useState("");
  const [myTemplates, setMyTemplates] = useState([]);
  const [templateStatus, setTemplateStatus] = useState(""); // "" | "saving" | "saved" | "error" | "loading"
  const [round] = useState(createEmptyRound());
  const [screen, setScreen] = useState("setup");
  // CRITICAL_GUARDS.md Guard #41: set (instead of applying the restored
  // snapshot immediately) when mount-time restore finds a completed round
  // stale by STALE_ROUND_HOURS+. Shape: { snapshot, successMessage,
  // hoursSince, completedAt }. Screen switches to "stale-gate" until the
  // person explicitly acknowledges it (see the stale-gate render branch
  // and resolveStaleRoundGate()).
  const [staleRoundGate, setStaleRoundGate] = useState(null);
  const [roundCode, setRoundCode] = useState(null);
  // Always mirrors the current roundCode — used by async fetch callbacks
  // (mount-time restore, background polls) to verify the round they were
  // fetching for is STILL the one currently active before applying
  // anything. Confirmed real bug: without this, a fetch kicked off for
  // whatever round code happened to be in storage when the app opened
  // could resolve AFTER the user reset and set up a genuinely new round,
  // silently overwriting it with an unrelated old round's data.
  const roundCodeRef = useRef(null);
  useEffect(() => { roundCodeRef.current = roundCode; }, [roundCode]);
  const [roundName, setRoundName] = useState("");
  const [syncChannel] = useState(null);
const lastSyncedAt = useRef(null);
const lastLocalSaveAt = useRef(null); // timestamp of last local score change
const isEnteringScore = useRef(false); // true while user is actively typing a score

// Fire-and-forget round notification to Edge Function
// Holes are played in order and wrap from 18 back to 1 (a round can start on
// hole 10 and finish on hole 9).
function nextHoleAfter(hole) {
  return hole >= 18 ? 1 : hole + 1;
}

// First hole in play order (from the start hole) with a missing score for any
// active player. exceptHole is skipped. Returns null if nothing is blank.
function getFirstBlankHole(scores, activePlayers, startHole, exceptHole) {
  const order = [];
  let h = Number(startHole) || 1;
  for (let i = 0; i < 18; i++) {
    order.push(h);
    h = nextHoleAfter(h);
  }
  const isBlank = (hole) => activePlayers.some((p) => !Number.isFinite(scores?.[hole]?.[p.id]));
  return order.find((hole) => hole !== exceptHole && isBlank(hole)) ?? null;
}

// The holes this round actually covers: from the start hole in play order, up
// to and including the last hole anyone has scored. Holes never reached are
// not part of the round. Returns [] if nothing is scored yet.
function getPlayedHoles(scores, activePlayers, startHole) {
  const order = [];
  let h = Number(startHole) || 1;
  for (let i = 0; i < 18; i++) {
    order.push(h);
    h = nextHoleAfter(h);
  }
  let lastIndex = -1;
  order.forEach((hole, i) => {
    const holeScores = scores?.[hole] || {};
    if (activePlayers.some((p) => Number.isFinite(holeScores[p.id]))) lastIndex = i;
  });
  return lastIndex < 0 ? [] : order.slice(0, lastIndex + 1);
}

function notifyRound(event, code) {
  try {
    const playerNames = allPlayers
      .filter(p => p.name && !p.name.match(/^P\d+$/))
      .map(p => p.name);
    const leaderboard = (computedResults?.playerLedger || [])
      .map(r => ({ name: allPlayers.find(p => p.id === r.playerId)?.name || r.playerId, total: r.total }))
      .sort((a, b) => b.total - a.total);
    const ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im5sbXlsbHhocnVndWlmaGRvbmRpIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzg3NjE2NzcsImV4cCI6MjA5NDMzNzY3N30.ihwKM57Ik8BgwHE_20yLbjzp2egARxs9H3jTrgyeb_w";
    fetch(`https://nlmyllxhruguifhdondi.supabase.co/functions/v1/notify-round`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "apikey": ANON_KEY,
        "Authorization": `Bearer ${ANON_KEY}`,
      },
      body: JSON.stringify({ event, roundCode: code || roundCode, course: course?.name, players: playerNames, leaderboard }),
    }).catch(() => {}); // silent fail — notification is non-critical
  } catch {
    // never throw — notification must never break the app
  }
}
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState("");
  const [currentHole, setCurrentHole] = useState(1);
  const [showScorecardEdit, setShowScorecardEdit] = useState(false);
  const [lastHoleSaved, setLastHoleSaved] = useState(null);
  // CONFIRMED REAL BUG (Aug 2026): completedAt was only ever written
  // directly to localStorage the moment a round reached hole 18 — it
  // never existed as a React state variable at all, so
  // buildCurrentRoundSnapshot (which only knows about React state) could
  // never include it. It correctly showed up locally but never actually
  // reached Supabase — completedAt stayed null in the database even
  // after a round was genuinely finished and saved.
  const [completedAt, setCompletedAt] = useState(null);
  const [finishPromptHidden, setFinishPromptHidden] = useState(false);
  const [focusGameTarget, setFocusGameTarget] = useState(null);
  const [pendingNextGameIndex, setPendingNextGameIndex] = useState(null);
  const [showProjectedSettlement, setShowProjectedSettlement] = useState(false);
  const [isJoiner, setIsJoiner] = useState(false);
  // A joined phone is view-only until "Edit scores" is tapped, so merely
  // looking at a round can never write to it.
  const [canEditJoined, setCanEditJoined] = useState(false);
  const joinedViewOnly = isJoiner && !canEditJoined;
  // True while this phone has changes that haven't reached the database yet.
  // A background refresh must not replace those changes.
  const unsavedRef = useRef(false);
  // Final Final (Sep 2026): true when the currently loaded round is a
  // finalized record (id ending in F, F2, F3...) rather than a live
  // round. Gates the autosave effect off entirely — see its useEffect —
  // and swaps the normal sync UI for an explicit "Save Edits to New
  // Version" action. See roundSync.js finalizeRound/saveRoundRevision.
  const [isFinalRecord, setIsFinalRecord] = useState(false);
  // Stored separately from isFinalRecord because buildCurrentRoundSnapshot
  // rebuilds its snapshot from individual named state pieces, not a raw
  // passthrough of whatever was loaded — originalRoundCode (set on the
  // data blob at finalize time) would silently not survive a load-edit-
  // resave cycle otherwise, and "Save Edits to New Version" needs it to
  // know which round's version history to append to.
  const [finalRecordOriginalCode, setFinalRecordOriginalCode] = useState(null);
  // Wolf: per-hole config (partner, shuck, hammer). Keyed by hole number.
  // Freely editable anytime per Section 14 — no locking, just plain state.
  const [wolfHoles, setWolfHoles] = useState({});
  const updateWolfHole = (hole, updates) => {
    setWolfHoles((prev) => {
      const next = { ...prev, [hole]: { ...prev[hole], ...updates } };
      // Same direct-write protection as setScore, for the same reason —
      // partner picks, Hammer entries, and tier declarations are exactly
      // the kind of hard-to-recreate data this whole investigation started
      // over. Written inside the updater so it always uses the true next
      // value, not a closure that could be one tap behind.
      if (roundCode) {
        safeMergeWriteJsonStorage(AUTO_ROUND_KEY, { wolfHoles: next }, buildCurrentRoundSnapshot);
      }
      return next;
    });
  };

  // Team Press manual call (Aug 2026) — toggles a specific matchup's
  // manual press for a specific hole. Stored per-matchup (keyed by label,
  // e.g. "Team 1 vs Team 2") on the specific teamGames[gameIndex] segment,
  // so Team 1 vs Team 2 and Team 1 vs Team 3 calling separate presses on
  // the same hole don't collide — confirmed design, same independence
  // already established for 1v1 Press matches.
  const toggleTeamManualPress = (gameIndex, label, hole) => {
    setTeamGames((prev) => {
      const next = prev.map((g, i) => {
        if (i !== gameIndex) return g;
        const existing = g.manualPressHoles || {};
        const forLabel = existing[label] || [];
        const nextForLabel = forLabel.includes(hole)
          ? forLabel.filter((h) => h !== hole)
          : [...forLabel, hole];
        return { ...g, manualPressHoles: { ...existing, [label]: nextForLabel } };
      });
      if (roundCode) {
        safeMergeWriteJsonStorage(AUTO_ROUND_KEY, { teamGames: next }, buildCurrentRoundSnapshot);
      }
      return next;
    });
  };

  const [expandedGame, setExpandedGame] = useState(null);
  const [saveMessage, setSaveMessage] = useState(null);
  const [showRoundCompleteModal, setShowRoundCompleteModal] = useState(false);
  const [roundSaveName, setRoundSaveName] = useState("");
  const [saveToStats, setSaveToStats] = useState(true);
  const [showBugReport, setShowBugReport] = useState(false);
  const [enableTeamGame, setEnableTeamGame] = useState(true);
  const [teamGameFormat, setTeamGameFormat] = useState("press");
  const [loadedTemplate, setLoadedTemplate] = useState(null); // tracks which template is active // "press"|"standard"|"longshort"|"match_fbt"|"stroke"
  const [teamMatchConfig, setTeamMatchConfig] = useState({
    matchPlayFront: true, matchPlayBack: true, matchPlayTotal: true,
    strokeScoring: "net", strokePayoutMode: "winloss", strokeCombined: false,
    strokeFront: false, strokeBack: false, strokeTotal: true,
    // Team game birdie settings (moved from global birdiesEnabled/birdieBetAmount/toyRule)
    teamBirdiesEnabled: false,
    teamBirdieBetAmount: 5,
    teamToyRule: false,
    wolfSettlementStyle: "pooled", // default is "Split the Pot" - Harrison can't reverse-engineer Pay Each Winner math live at the tee box
  });
  const [noPar3TeamGame, setNoPar3TeamGame] = useState(false);
  const [autoRestoreComplete, setAutoRestoreComplete] = useState(false);
  const [deviceId] = useState(() => getDeviceId());
  const [recentRounds, setRecentRounds] = useState([]);
  const [showRecentRounds, setShowRecentRounds] = useState(false);
  const scoreEntryRef = useRef(null);
  const wolfCardRef = useRef(null); // Wolf's tee-box card sits above score entry — scroll target needs to point here on Wolf rounds, not past it.

  // CONFIRMED REAL GAP (Aug 2026): the only place this app ever scrolled to
  // Score Entry was the hole-advance handler after saving a hole. Landing
  // on the Live screen any other way — Start Round, resuming an
  // in-progress round, navigating back from Results — never scrolled at
  // all, so whatever rendered above Score Entry (Wolf's card; now also
  // LiveMatchStatus) was just however the page happened to load, with no
  // guarantee Score Entry was the first thing visible. Score Entry must be
  // the first thing that fills the screen — this covers every path that
  // sets screen to "live", not just the hole-advance one.
  useEffect(() => {
    if (screen !== "live") return;
    const t = setTimeout(() => {
      const target = teamGameFormat === "wolf" ? wolfCardRef.current : scoreEntryRef.current;
      target?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 0);
    return () => clearTimeout(t);
  }, [screen, teamGameFormat]);


  function createDefaultTeamGame(index = 0) {
    return {
      id: `team-game-${Date.now()}-${index}`,
      holes: "",
      birdieEnabled: false,
      birdieBet: 0,
      teams: {},
      pressTrigger: 1,
    };
  }

  const [teamGames, setTeamGames] = useState([
    createDefaultTeamGame(1),
    createDefaultTeamGame(2),
    createDefaultTeamGame(3),
  ]);

  const [teamGameUnitAmount, setTeamGameUnitAmount] = useState(5);
  const [pressTrigger, setPressTrigger] = useState(1);
  const [birdiesEnabled, setBirdiesEnabled] = useState(false);
  const [birdieBetAmount, setBirdieBetAmount] = useState(5);

  // Skins
  const [skinsEnabled, setSkinsEnabled] = useState(false);
  const [skinsType, setSkinsType] = useState("value");
  const [skinsGross, setSkinsGross] = useState(false);
  const [skinValueAmount, setSkinValueAmount] = useState(5);
  const [skinCarryover, setSkinCarryover] = useState(true);
  const [skinBirdie, setSkinBirdie] = useState(false);
  const [skinBirdieDoubleCarryover, setSkinBirdieDoubleCarryover] = useState(false);
  const [potType, setPotType] = useState("nocarryover");
  const [potDonation, setPotDonation] = useState(10);
  const [potBaseUnit, setPotBaseUnit] = useState(1);
  const [toyRule, setToyRule] = useState(false);
  const [setupMessage, setSetupMessage] = useState("");

  const players = useMemo(
    () => getActivePlayers(allPlayers, mode),
    [allPlayers, mode]
  );
  
  

  const activePlayerIds = useMemo(
    () => new Set(players.map((p) => p.id)),
    [players]
  );


  const context = useMemo(
    () => ({
      players,
      course,
      scores,      
      handicapMode,
      noPar3TeamGame,
      // CONFIRMED REAL BUG (Aug 2026): this gate never checked format —
      // only enableTeamGame. Setup's own selector for this only shows
      // for Press, matching Spread's actual documented purpose ("across
      // each 6-hole game"), but nothing here enforced that. Fixed at
      // the source in Setup's format-switch handler too, but this
      // second check protects any round that was already carrying a
      // stale "spread" value from before that fix existed.
      getHandicapStrokesFn: (enableTeamGame && handicapDistribution === "spread" && teamGameFormat === "press")
        ? getSpreadHandicapStrokes
        : getHandicapStrokes,
    }),
    [
      players,
      course,
      scores,
      handicapMode,
      noPar3TeamGame,
      enableTeamGame,
      handicapDistribution,
      teamGameFormat,
    ]
  );

  // Group Handicap Mode override (Aug 2026) — same shape as `context`
  // above, but Team Games and 9-Point read handicapMode from here
  // instead, when the override is on. 1v1 always uses `context` above
  // directly and is never affected by this, regardless of the override.
  const effectiveGroupHandicapMode = groupHandicapOverride ? groupHandicapMode : handicapMode;
  const teamContext = useMemo(
    () => ({
      players,
      course,
      scores,
      handicapMode: effectiveGroupHandicapMode,
      noPar3TeamGame,
      getHandicapStrokesFn: (enableTeamGame && teamGameFormat === "press")
        ? (handicapDistribution === "spread"
          ? getSpreadHandicapStrokes
          : handicapDistribution === "custom"
            ? buildCustomSegmentStrokesFn(customSegmentStrokes)
            : getHandicapStrokes)
        : getHandicapStrokes,
    }),
    [
      players,
      course,
      scores,
      effectiveGroupHandicapMode,
      noPar3TeamGame,
      enableTeamGame,
      handicapDistribution,
      teamGameFormat,
      customSegmentStrokes,
    ]
  );


  function handleModeChange(nextMode) {
    setMode(nextMode);
    setSetupMessage("Mode updated.");
  }


  // Auto-capitalize: capitalize first letter of each word
  function autoCapitalize(str) {
    return str.replace(/(?:^|\s)\S/g, c => c.toUpperCase());
  }

  function handlePlayerChange(index, field, value) {
    if (field === "name") value = autoCapitalize(value);

    // Generate round code early when first player name is entered
    // so Supabase backup starts immediately (protects against iOS localStorage loss)
    if (field === "name" && value.trim() && !roundCode) {
      // CRITICAL FIX (Aug 2026): !roundCode can only mean no round identity
      // exists yet for this session — there is no legitimate scenario
      // where real scores or Wolf selections should already be present at
      // this exact moment. Confirmed real bug: leftover scores/wolfHoles
      // from an earlier session (restored automatically on app mount, or
      // simply never cleared) silently survived underneath a genuinely
      // new round's player setup, since there was no dedicated "New
      // Round" action guaranteeing a clean slate — starting to type new
      // player names was the only real signal available. Round 7472:
      // real scores and real player identities from two DIFFERENT rounds
      // ended up merged under one code, confirmed via direct Supabase
      // inspection (a single row, not a duplicate — this was a stale
      // in-state merge, not a round-code collision).
      setScores({});
      setWolfHoles({});
      const earlyCode = generateRoundCode();
      setRoundCode(earlyCode); // set immediately — typing must stay instant
      localStorage.setItem(ROUND_CODE_KEY, earlyCode);
      // Verify uniqueness in the background. This is the moment a brand
      // new round's identity first gets established — if this code
      // already belongs to an old round sitting in Supabase, silently
      // upgrade to a genuinely free one before any real data (scores,
      // players) has a chance to be written under the colliding code.
      generateUniqueRoundCode(20, earlyCode).then((verifiedCode) => {
        if (verifiedCode !== earlyCode) {
          setRoundCode(verifiedCode);
          localStorage.setItem(ROUND_CODE_KEY, verifiedCode);
        }
      });
    }

    setAllPlayers((prev) =>
      prev.map((player, i) => {
        if (i !== index) return player;

        if (field === "hcp") {
            if (value === "") {
                return {
                    ...player,
                    hcp: "",
    };
  }

            const num = Number(value);
            return {
                ...player,
                hcp: Number.isFinite(num) ? num : "",
  };
}

        return {
          ...player,
          [field]: value,
        };
      })
    );

    setSetupMessage(
      field === "hcp" ? "Handicap updated." : "Player name updated."
    );
  }

  function normalizeTeam(team) {
    return (team || []).filter(Boolean);
  }

const getTeamGameSelection = useCallback((index) => {
  const game = teamGames[index];
  return sanitizeGameSelection(
    game?.teams || getDefaultTeamSelection(),
    mode
  );
}, [teamGames, mode]); // eslint-disable-line react-hooks/exhaustive-deps
  // NOT a simple fix: getDefaultTeamSelection/sanitizeGameSelection close
  // over players/mode/activePlayerIds (real component state), so they're
  // correctly NOT stable references. Adding them directly to this array
  // would defeat the useCallback's memoization entirely. A real fix means
  // wrapping getDefaultTeamSelection, getTeamValues, dedupePreserveOrder,
  // and sanitizeGameSelection each in their own correctly-scoped
  // useCallback first — a genuine 4-function refactor, not a one-line
  // change. Backlogged as its own careful pass, not rushed here.


function applyPreset(preset) {
  if (preset === "6-6-6") {
    setTeamGames(prev => [
      { ...createDefaultTeamGame(1), holes: 6, teams: prev[0]?.teams || {} },
      { ...createDefaultTeamGame(2), holes: 6, teams: prev[1]?.teams || {} },
      { ...createDefaultTeamGame(3), holes: 6, teams: prev[2]?.teams || {} },
    ]);
    return;
  }

  if (preset === "9-9") {
    setTeamGames(prev => [
      { ...createDefaultTeamGame(1), holes: 9, teams: prev[0]?.teams || {} },
      { ...createDefaultTeamGame(2), holes: 9, teams: prev[1]?.teams || {} },
    ]);
  }
}
  
  function getDefaultTeamSelection() {
    const ids = players.map((p) => p.id);

    if (mode === "3p") {
      return {
        team1: [ids[0] || "", ids[1] || ""],
        team2: [ids[2] || ""],
      };
    }

    if (mode === "4p") {
      return {
        team1: [ids[0] || "", ids[1] || ""],
        team2: [ids[2] || "", ids[3] || ""],
      };
    }

    return {
      team1: [ids[0] || "", ids[1] || ""],
      team2: [ids[2] || "", ids[3] || ""],
      team3: [ids[2] || "", ids[4] || ""],
      team4: [ids[4] || "", ids[3] || ""],
    };
  }

  function getTeamValues(selection, teamKey, slots) {
    const existing = selection?.[teamKey] || [];
    return Array.from({ length: slots }, (_, i) => existing[i] || "");
  }

  function dedupePreserveOrder(values) {
    const seen = new Set();

    return values.map((value) => {
      if (!value || !activePlayerIds.has(value) || seen.has(value)) return "";
      seen.add(value);
      return value;
    });
  }

  function sanitizeGameSelection(selection, currentMode) {
    const safeSelection = selection || getDefaultTeamSelection();

    if (currentMode === "3p") {
      const team1 = dedupePreserveOrder(getTeamValues(safeSelection, "team1", 2));
      const team1Set = new Set(team1.filter(Boolean));
      const rawTeam2 = getTeamValues(safeSelection, "team2", 1).map((id) =>
        team1Set.has(id) ? "" : id
      );

      return {
        team1,
        team2: dedupePreserveOrder(rawTeam2),
      };
    }

    if (currentMode === "4p") {
      const team1 = dedupePreserveOrder(getTeamValues(safeSelection, "team1", 2));
      const team1Set = new Set(team1.filter(Boolean));
      const rawTeam2 = getTeamValues(safeSelection, "team2", 2).map((id) =>
        team1Set.has(id) ? "" : id
      );

      return {
        team1,
        team2: dedupePreserveOrder(rawTeam2),
      };
    }

    const team1 = dedupePreserveOrder(getTeamValues(safeSelection, "team1", 2));
    const team1Set = new Set(team1.filter(Boolean));

    const sanitizeAgainstTeam1 = (teamKey) =>
      dedupePreserveOrder(
        getTeamValues(safeSelection, teamKey, 2).map((id) =>
          team1Set.has(id) ? "" : id
        )
      );

    return {
      team1,
      team2: sanitizeAgainstTeam1("team2"),
      team3: sanitizeAgainstTeam1("team3"),
      team4: sanitizeAgainstTeam1("team4"),
    };
  }

  function hasDuplicateSelections(selection, currentMode) {
    const hasDupesWithinTeam = (team) => {
      const clean = (team || []).filter(Boolean);
      return new Set(clean).size !== clean.length;
    };

    if (currentMode === "3p") {
      const team1 = (selection.team1 || []).filter(Boolean);
      const team2 = (selection.team2 || []).filter(Boolean);

      if (hasDupesWithinTeam(team1) || hasDupesWithinTeam(team2)) {
        return true;
      }

      const all = [...team1, ...team2];
      return new Set(all).size !== all.length;
    }

    if (currentMode === "4p") {
      const team1 = (selection.team1 || []).filter(Boolean);
      const team2 = (selection.team2 || []).filter(Boolean);

      if (hasDupesWithinTeam(team1) || hasDupesWithinTeam(team2)) {
        return true;
      }

      const all = [...team1, ...team2];
      return new Set(all).size !== all.length;
    }

    const team1 = (selection.team1 || []).filter(Boolean);
    const team2 = (selection.team2 || []).filter(Boolean);
    const team3 = (selection.team3 || []).filter(Boolean);
    const team4 = (selection.team4 || []).filter(Boolean);

    if (
      hasDupesWithinTeam(team1) ||
      hasDupesWithinTeam(team2) ||
      hasDupesWithinTeam(team3) ||
      hasDupesWithinTeam(team4)
    ) {
      return true;
    }

    const teamKey = (team) => [...team].sort().join("|");
    const keys = [team1, team2, team3, team4]
      .filter((team) => team.length > 0)
      .map(teamKey);

    return new Set(keys).size !== keys.length;
  }



  function updateTeamGameTeam(index, teamKey, slotIndex, value) {
  const current = getTeamGameSelection(index);
  const nextTeam = [...(current[teamKey] || [])];
  nextTeam[slotIndex] = value;

  let nextSelection = {
    ...current,
    [teamKey]: nextTeam,
  };

  // 🔥 AUTO-BUILD TEAMS

  // ===== 5 PLAYER =====
  if (mode === "5p" && teamKey === "team1") {
    const team1 = nextSelection.team1 || [];

    if (team1.filter(Boolean).length === 2) {
      const team1Set = new Set(team1);

      const remaining = players
        .map((p) => p.id)
        .filter((id) => !team1Set.has(id));

      if (remaining.length === 3) {
        const [p3, p4, p5] = remaining;

        nextSelection.team2 = [p3, p4];
        nextSelection.team3 = [p3, p5];
        nextSelection.team4 = [p4, p5];
      }
    }
  }

  // ===== 4 PLAYER =====
  if (mode === "4p" && teamKey === "team1") {
    const team1 = nextSelection.team1 || [];

    if (team1.filter(Boolean).length === 2) {
      const team1Set = new Set(team1);

      const remaining = players
        .map((p) => p.id)
        .filter((id) => !team1Set.has(id));

      if (remaining.length === 2) {
        nextSelection.team2 = remaining;
      }
    }
  }

  // ===== 3 PLAYER =====
  if (mode === "3p" && teamKey === "team1") {
    const team1 = nextSelection.team1 || [];

    if (team1.filter(Boolean).length === 2) {
      const team1Set = new Set(team1);

      const remaining = players
        .map((p) => p.id)
        .filter((id) => !team1Set.has(id));

      if (remaining.length === 1) {
        nextSelection.team2 = [remaining[0]];
      }
    }
  }

  nextSelection = sanitizeGameSelection(nextSelection, mode);

  if (hasDuplicateSelections(nextSelection, mode)) {
    setSetupMessage("Duplicate players in team selections are not allowed.");
    return;
  }

  setTeamGames((prev) =>
    prev.map((game, i) =>
      i === index
        ? {
            ...game,
            teams: nextSelection,
          }
        : game
    )
  );
}

  function getAvailablePlayersForTeam(gameIndex, teamKey, slotIndex) {
    const selection = getTeamGameSelection(gameIndex);

    if (mode === "3p") {
      if (teamKey === "team1") {
        const otherSelected = (selection.team1 || []).filter(
          (value, idx) => idx !== slotIndex && value
        );
        const blocked = new Set(otherSelected);

        return players.filter(
          (player) =>
            !blocked.has(player.id) ||
            player.id === (selection.team1?.[slotIndex] || "")
        );
      }

      const team1Set = new Set((selection.team1 || []).filter(Boolean));
      return players.filter(
        (player) =>
          !team1Set.has(player.id) ||
          player.id === (selection.team2?.[0] || "")
      );
    }

    if (mode === "4p") {
      if (teamKey === "team1") {
        const otherSelected = (selection.team1 || []).filter(
          (value, idx) => idx !== slotIndex && value
        );
        const blocked = new Set(otherSelected);

        return players.filter(
          (player) =>
            !blocked.has(player.id) ||
            player.id === (selection.team1?.[slotIndex] || "")
        );
      }

      const team1Set = new Set((selection.team1 || []).filter(Boolean));
      const sameTeamOthers = (selection.team2 || []).filter(
        (value, idx) => idx !== slotIndex && value
      );
      const blocked = new Set([...team1Set, ...sameTeamOthers]);

      return players.filter(
        (player) =>
          !blocked.has(player.id) ||
          player.id === (selection.team2?.[slotIndex] || "")
      );
    }

    if (teamKey === "team1") {
      const otherSelected = (selection.team1 || []).filter(
        (value, idx) => idx !== slotIndex && value
      );
      const blocked = new Set(otherSelected);

      return players.filter(
        (player) =>
          !blocked.has(player.id) ||
          player.id === (selection.team1?.[slotIndex] || "")
      );
    }

    const team1Set = new Set((selection.team1 || []).filter(Boolean));
    const sameTeamOthers = (selection[teamKey] || []).filter(
      (value, idx) => idx !== slotIndex && value
    );
    const blocked = new Set([...team1Set, ...sameTeamOthers]);

    return players.filter(
      (player) =>
        !blocked.has(player.id) ||
        player.id === (selection[teamKey]?.[slotIndex] || "")
    );
  }

function getPlayerNameById(playerId) {
  return players.find((player) => player.id === playerId)?.name || "";
}

function getTeamDisplayName(team = []) {
  const names = team.filter(Boolean).map(getPlayerNameById);
  return names.length ? names.join(" / ") : "Not selected";
}

  function renderPlayerSelect(gameIndex, teamKey, slotIndex) {
  const selection = getTeamGameSelection(gameIndex);
  const value = selection[teamKey]?.[slotIndex] || "";
  const options = getAvailablePlayersForTeam(gameIndex, teamKey, slotIndex);

  return (
    <select
      key={`${teamKey}-${slotIndex}`}
      value={value}
      onChange={(e) =>
        updateTeamGameTeam(gameIndex, teamKey, slotIndex, e.target.value)
      }
      style={{
        fontSize: 16,
        padding: 8,
        minWidth: 140,
        borderRadius: 6,
        border: "1px solid #bbb",
        background: "#fff",
      }}
    >
      <option value="">Select player</option>
      {options.map((player) => (
        <option key={player.id} value={player.id}>
          {player.name}
        </option>
      ))}
    </select>
  );
}

  function renderTeamSelectors(gameIndex) {
   if (mode === "5p") {
  const selection = getTeamGameSelection(gameIndex);

  return (
    <>
      <div
        style={{
          marginTop: 10,
          padding: 10,
          background: "#f7f7f7",
          border: "1px solid #ddd",
          borderRadius: 6,
        }}
      >
        <strong>5-Player Team Game</strong>
        <div style={{ fontSize: 13, marginTop: 4 }}>
          Pick the wheel team. The app builds the three opponent pairs.
        </div>
      </div>

      <div style={{ marginTop: 10 }}>
        <strong>Wheel Team</strong>
        <div style={{ fontSize: 13, color: "#555", marginTop: 2 }}>
          Pick 2 players
        </div>
        <div style={{ display: "flex", gap: 8, marginTop: 6, flexWrap: "wrap" }}>
          {[0, 1].map((slotIndex) =>
            renderPlayerSelect(gameIndex, "team1", slotIndex)
          )}
        </div>
      </div>

      <div style={{ marginTop: 12 }}>
        <strong>Opponent Pair 1</strong>
        <div style={{ fontSize: 13, color: "#555", marginTop: 2 }}>
          {getTeamDisplayName(selection.team2)}
        </div>
        <div style={{ display: "flex", gap: 8, marginTop: 6, flexWrap: "wrap" }}>
          {[0, 1].map((slotIndex) =>
            renderPlayerSelect(gameIndex, "team2", slotIndex)
          )}
        </div>
      </div>

      <div style={{ marginTop: 12 }}>
        <strong>Opponent Pair 2</strong>
        <div style={{ fontSize: 13, color: "#555", marginTop: 2 }}>
          {getTeamDisplayName(selection.team3)}
        </div>
        <div style={{ display: "flex", gap: 8, marginTop: 6, flexWrap: "wrap" }}>
          {[0, 1].map((slotIndex) =>
            renderPlayerSelect(gameIndex, "team3", slotIndex)
          )}
        </div>
      </div>

      <div style={{ marginTop: 12 }}>
        <strong>Opponent Pair 3</strong>
        <div style={{ fontSize: 13, color: "#555", marginTop: 2 }}>
          {getTeamDisplayName(selection.team4)}
        </div>
        <div style={{ display: "flex", gap: 8, marginTop: 6, flexWrap: "wrap" }}>
          {[0, 1].map((slotIndex) =>
            renderPlayerSelect(gameIndex, "team4", slotIndex)
          )}
        </div>
      </div>
    </>
  );
}

    if (mode === "4p") {
      return (
        <>
          <div style={{ marginTop: 8 }}>
            <strong>Team 1</strong>
            <div style={{ display: "flex", gap: 6, marginTop: 4 }}>
              {[0, 1].map((slotIndex) =>
                renderPlayerSelect(gameIndex, "team1", slotIndex)
              )}
            </div>
          </div>

          <div style={{ marginTop: 8 }}>
            <strong>Team 2</strong>
            <div style={{ display: "flex", gap: 6, marginTop: 4 }}>
              {[0, 1].map((slotIndex) =>
                renderPlayerSelect(gameIndex, "team2", slotIndex)
              )}
            </div>
          </div>
        </>
      );
    }

    return (
      <>
        <div style={{ marginTop: 8 }}>
          <strong>Team 1 (2 players)</strong>
          <div style={{ display: "flex", gap: 6, marginTop: 4 }}>
            {[0, 1].map((slotIndex) =>
              renderPlayerSelect(gameIndex, "team1", slotIndex)
            )}
          </div>
        </div>

        <div style={{ marginTop: 8 }}>
          <strong>Team 2 (1 player)</strong>
          <div style={{ display: "flex", gap: 6, marginTop: 4 }}>
            {renderPlayerSelect(gameIndex, "team2", 0)}
          </div>
        </div>
      </>
    );
  }

function addMatch() {
  if (players.length < 2) return;

  setMatches((prev) => [
    ...prev,
    {
      id: createId("match"),
      p1Id: players[0].id,
      p2Id: players[1].id,
      type: "standard",
      bet: 10,
      birdieEnabled: false,
      birdieBet: 5,
      toyRule: false,
      noPar3Strokes: false,
      matchPlayFront: true,
matchPlayBack: true,
matchPlayTotal: true,
strokeScoring: "net",
strokePayoutMode: "winloss",
strokeFront: true,
strokeBack: true,
strokeTotal: true,
    },
  ]);
}

function autoCreateMatches() {
  if (players.length < 2) return;

  const numCombinations = (players.length * (players.length - 1)) / 2;
  const defaultBet = Number(teamGameUnitAmount) || 5;

  if (matches.length > 0) {
    const confirmed = window.confirm(
      `Replace ${matches.length} existing match${matches.length === 1 ? "" : "es"} with ${numCombinations} new 1v1 matches?`
    );
    if (!confirmed) return;
  }

  const newMatches = [];
  for (let i = 0; i < players.length; i++) {
    for (let j = i + 1; j < players.length; j++) {
      newMatches.push({
        id: createId("match"),
        p1Id: players[i].id,
        p2Id: players[j].id,
        type: "standard",
        bet: defaultBet,
        birdieEnabled: true,
        birdieBet: defaultBet,
        toyRule: false,
        noPar3Strokes: false,
        matchPlayFront: true,
        matchPlayBack: true,
        matchPlayTotal: true,
        strokeScoring: "net",
        strokePayoutMode: "winloss",
        strokeFront: true,
        strokeBack: true,
        strokeTotal: true,
      });
    }
  }
  setMatches(newMatches);
}

// Shared "add a points-game match" function (Aug 2026, player-flexibility
// fix Sep 2026) — 9/12/20-Point are one game, not three, so this is one
// function parameterized by player count rather than three independent
// copies. Auto-includes the first N active players as a sensible default
// (overridable via the player-picker shown in Setup whenever the round has
// more active players than this format needs); when the count matches
// exactly, there's nothing to pick and this is the final answer.
function addPointsGameMatch(requiredCount) {
  // CONFIRMED REAL BUG (Sep 2026): this used to hard-require the round's
  // overall mode to exactly match the point-game's player count — a
  // 9-Point match (needs 3) was structurally impossible to add in a
  // 4-player round, even though nothing about 9-Point actually requires
  // the WHOLE round to be exactly 3 players, only that 3 of them are
  // chosen for it. Confirmed design (Tim, Sep 2026): the only real
  // requirement is having enough active players; which players go in the
  // format is now a selection (see the player-picker below), not an
  // assumption baked into round size.
  if (players.length < requiredCount) return;

  let defaultIds = players.slice(0, requiredCount).map((p) => p.id).filter(Boolean);

  // Remember the last players picked for this format whenever it's being
  // chosen from a genuine excess (more active players than the format
  // needs) — only meaningful then, since an exact-count round has nothing
  // to remember (every active player is the only possible answer).
  if (players.length > requiredCount) {
    try {
      const saved = JSON.parse(
        localStorage.getItem(lastPointsPlayersKey(requiredCount)) || "null"
      );

      if (
        Array.isArray(saved) &&
        saved.length === requiredCount &&
        saved.every((id) => players.some((p) => p.id === id))
      ) {
        defaultIds = saved;
      }
    } catch {
      // ignore localStorage issues
    }
  }

  const idFields = ["p1Id", "p2Id", "p3Id", "p4Id", "p5Id"];
  const idPatch = {};
  idFields.forEach((field, i) => { idPatch[field] = defaultIds[i]; });

  setMatches((prev) => [
    ...prev,
    {
      id: createId("nine-point"),
      gameType: "ninePoint",
      ...idPatch,
      blitzEnabled: false,
      birdieDoublePoints: false,
      eagleTriplePoints: false,
      bet: 1,
      birdieEnabled: false,
      birdieBet: 1,
      toyRule: false,
      noPar3Strokes: false,
    },
  ]);
}

function addNinePointMatch() {
  addPointsGameMatch(3);
}

function addTwelvePointMatch() {
  addPointsGameMatch(4);
}

function addTwentyPointMatch() {
  addPointsGameMatch(5);
}

  function updateMatch(id, patch) {
  setMatches((prev) => {
    const next = prev.map((m) => (m.id === id ? { ...m, ...patch } : m));

    const updated = next.find((m) => m.id === id);

    if (updated?.gameType === "ninePoint") {
      const ids = getNinePointPlayerIds(updated);

      // Remember whichever players were actually picked, for any of the
      // three formats — meaningful whenever this round has more active
      // players than the format needs (see addPointsGameMatch).
      if (ids.length >= 3 && new Set(ids).size === ids.length) {
        localStorage.setItem(
          lastPointsPlayersKey(ids.length),
          JSON.stringify(ids)
        );
      }
    }

    return next;
  });
}

  function  removeMatch(id) {
    setMatches((prev) => prev.filter((m) => m.id !== id));
  }

  const matchResults = useMemo(() => {
    return matches.map((match) => {
      // 9-Point is functionally the Team Game for 3-player mode, not a
      // separate third category (confirmed Aug 2026) — it uses
      // teamContext so it respects the group handicap override the
      // same way real team games do, while every other 1v1 match keeps
      // reading from the main context, unaffected by that override.
      const activeContext = match.gameType === "ninePoint" ? teamContext : context;
      // 1v1 Press (Aug 2026): wraps playPressMatch the same way team
      // Press already does, instead of falling through playIndividualMatch's
      // generic "total = running * bet" fallback (which has no press
      // escalation logic at all — a match.type of "press" there would have
      // silently produced a flat, wrong payout).
      const result = match.type === "press"
        ? playIndividualPressMatch(match, activeContext)
        : playIndividualMatch(match, activeContext);
      return { match, result };
    });
  }, [matches, context, teamContext]);




  const teamGameResults = useMemo(() => {
  // Non-press formats: one whole-round team match, or (teamMatchConfig.splitByHalf)
  // two independent matches — front 9 and back 9 — each with its own teams.
  if (enableTeamGame && teamGameFormat !== "press") {
    const split = !!teamMatchConfig.splitByHalf && teamGames.length >= 2;
    const segments = split
      ? [{ index: 0, start: 1, end: 9, label: "Front 9" }, { index: 1, start: 10, end: 18, label: "Back 9" }]
      : [{ index: 0, start: 1, end: 18, label: null }];
    return segments.map((seg) => {
      const selected = getTeamGameSelection(seg.index);
      const team1 = (selected?.team1 || []).filter(Boolean);
      const team2 = (selected?.team2 || []).filter(Boolean);
      if (!team1.length || !team2.length) {
        // Incomplete teams for this half: keep its slot (so the other half still scores)
        return { index: seg.index, start: seg.start, end: seg.end, format: teamGameFormat, duplicateError: false, birdieEnabled: teamMatchConfig.teamBirdiesEnabled, matches: [] };
      }
      const matchDef = {
        ...teamMatchConfig,
        type: teamGameFormat,
        teamA: team1,
        teamB: team2,
        bet: Number(teamGameUnitAmount) || 0,
        ...(split ? { start: seg.start, end: seg.end, segmentLabel: seg.label } : {}),
      };
      const result = playTeamMatch(matchDef, teamContext);
      return {
        index: seg.index,
        start: seg.start,
        end: seg.end,
        format: teamGameFormat,
        duplicateError: false,
        birdieEnabled: teamMatchConfig.teamBirdiesEnabled,
        matches: [{ label: "Team 1 vs Team 2", result, teamA: team1, teamB: team2 }],
      };
    });
  }

  // Press format (existing logic) — only when team game is enabled
  if (!enableTeamGame) return [];
  return teamGames.map((game, index) => {
  const { start, end } = getTeamGameRange(teamGames, index);
  const selected = getTeamGameSelection(index);
  const trigger = game.pressTrigger ?? 1;

  if (hasDuplicateSelections(selected, mode)) {
    return {
      index,
      start,
      end,
      duplicateError: true,
      birdieEnabled: enableTeamGame && teamMatchConfig.teamBirdiesEnabled,
      matches: [],
    };
  }

  if (mode === "5p") {
    const team1 = normalizeTeam(selected.team1 || []);
    const team2 = normalizeTeam(selected.team2 || []);
    const team3 = normalizeTeam(selected.team3 || []);
    const team4 = normalizeTeam(selected.team4 || []);

    const teamMatches = [];

    if (team1.length === 2 && team2.length === 2) {
      teamMatches.push({
        label: "Team 1 vs Team 2",
        result: playPressMatch({
          teamA: team1,
          teamB: team2,
          start,
          end,
          trigger,
          context: teamContext,
          manualPressHoles: game.manualPressHoles?.["Team 1 vs Team 2"] || [],
        }),
        
      });
    }

    if (team1.length === 2 && team3.length === 2) {
      teamMatches.push({
        label: "Team 1 vs Team 3",
        result: playPressMatch({
          teamA: team1,
          teamB: team3,
          start,
          end,
          trigger,
          context: teamContext,
          manualPressHoles: game.manualPressHoles?.["Team 1 vs Team 3"] || [],
        }),
        
      });
    }

    if (team1.length === 2 && team4.length === 2) {
      teamMatches.push({
        label: "Team 1 vs Team 4",
        result: playPressMatch({
          teamA: team1,
          teamB: team4,
          start,
          end,
          trigger,
          context: teamContext,
          manualPressHoles: game.manualPressHoles?.["Team 1 vs Team 4"] || [],
        }),
      });
    }

    return {
      index,
      start,
      end,
      duplicateError: false,
      birdieEnabled: enableTeamGame && teamMatchConfig.teamBirdiesEnabled,
      matches: teamMatches,
    };
  }

  if (mode === "4p") {
    const team1 = normalizeTeam(selected.team1 || []);
    const team2 = normalizeTeam(selected.team2 || []);

    const teamMatches = [];
    if (team1.length === 2 && team2.length === 2) {
      teamMatches.push({
        label: "Team 1 vs Team 2",
        result: playPressMatch({
          teamA: team1,
          teamB: team2,
          start,
          end,
          trigger,
          context: teamContext,
          manualPressHoles: game.manualPressHoles?.["Team 1 vs Team 2"] || [],
        }),
      });
    }

    return {
      index,
      start,
      end,
      duplicateError: false,
      birdieEnabled: enableTeamGame && teamMatchConfig.teamBirdiesEnabled,
      matches: teamMatches,
    };
  }

  const team1 = normalizeTeam(selected.team1 || []);
  const team2 = normalizeTeam(selected.team2 || []);

  const teamMatches = [];
  if (team1.length === 2 && team2.length === 1) {
    teamMatches.push({
      label: "Team 1 vs Team 2",
      result: playPressMatch({
        teamA: team1,
        teamB: team2,
        start,
        end,
        trigger,
        context: teamContext,
        manualPressHoles: game.manualPressHoles?.["Team 1 vs Team 2"] || [],
      }),
    });
  }

  return {
    index,
    start,
    end,
    duplicateError: false,
birdieEnabled: enableTeamGame && teamMatchConfig.teamBirdiesEnabled,
    matches: teamMatches,
  };
  }); // end press format map
  }, [enableTeamGame, teamGameFormat, teamMatchConfig, teamGames, teamGameUnitAmount, getTeamGameSelection, teamContext, mode]);



const birdieResults = buildBirdieResults({
  matches,
  matchResults,
  teamGames: enableTeamGame ? teamGames : [],
  teamGameResults: enableTeamGame ? teamGameResults : [],
  scores,
  course,
  getTeamGameSelection,
  birdiesEnabled: enableTeamGame ? teamMatchConfig.teamBirdiesEnabled : false,
  birdieBetAmount: teamMatchConfig.teamBirdieBetAmount,
  toyRule: teamMatchConfig.teamToyRule,
  players,
  handicapMode,
});
// Keyed by gameIndex, then playerId
const segmentBirdieAmounts = useMemo(() => {
  const result = {};
  teamGameResults.forEach((game) => {
    const gameIndex = game.index ?? 0;
    result[gameIndex] = {};
    players.forEach(p => { result[gameIndex][p.id] = 0; });
    (birdieResults || []).filter(e =>
      e.source === "team-birdie" &&
      Number(e.holeNumber) >= game.start &&
      Number(e.holeNumber) <= game.end
    ).forEach(e => {
      if (result[gameIndex][e.playerId] !== undefined) {
        result[gameIndex][e.playerId] += Number(e.amount || 0);
      }
    });
  });
  return result;
}, [teamGameResults, birdieResults, players]);

const activePlayers = useMemo(() => {
  if (enableTeamGame) return players;
  if (skinsEnabled && matches.length === 0) return players;

  const activePlayerIds = new Set();

  matches.forEach((match) => {
    if (match.p1Id) activePlayerIds.add(match.p1Id);
    if (match.p2Id) activePlayerIds.add(match.p2Id);
    if (match.p3Id) activePlayerIds.add(match.p3Id);
    if (match.p4Id) activePlayerIds.add(match.p4Id);
    if (match.p5Id) activePlayerIds.add(match.p5Id);
  });

  return players.filter((player) => activePlayerIds.has(player.id));
}, [enableTeamGame, players, matches, skinsEnabled]);

// WOLF: compute this round's Wolf balances (holes 1-15 only — Super Wolf
// 16-18 still blocked) using the tested, extracted engine function.
// Needs activePlayers, defined just above.
let wolfResult = null;
if (teamGameFormat === "wolf") {
  wolfResult = computeWolfRoundResult({
    activePlayers,
    wolfHoles,
    getFormat: getWolfFormat,
    course,
    scores,
    handicapMode,
    noPar3Strokes: noPar3TeamGame,
    betAmount: teamGameUnitAmount,
    wolfStyle: teamMatchConfig.wolfStyle || "harrison",
    settlementStyle: teamMatchConfig.wolfSettlementStyle || "pooled",
    birdieEnabled: !!teamMatchConfig.wolfBirdieMultiplierEnabled,
    addAHammerEnabled: !!teamMatchConfig.wolfAddAHammer,
    addAHammerHammerHolesOnly: !!teamMatchConfig.wolfAddAHammerHammerHolesOnly,
    shuckDoubles: teamMatchConfig.wolfShuckDoubles !== false,
    hammerEnabled: !!teamMatchConfig.wolfHammerEnabled,
    carryoverMode: teamMatchConfig.wolfCarryoverMode || "off",
    maxCarryover: teamMatchConfig.wolfLimitCarryover ? (Number(teamMatchConfig.wolfMaxCarryover) || 2) : null,
  });
}

const computedResults = scoreRound(round, {
  players,
  scores,
  matchResults,
  teamGames,
  teamGameResults,
  teamGameUnitAmount,
  pressTrigger,
  birdiesEnabled: teamMatchConfig.teamBirdiesEnabled,
  birdieBetAmount: teamMatchConfig.teamBirdieBetAmount,
  getTeamGameSelection,
  mode,
  birdieResults,
  noPar3TeamGame,
  wolfResult,
});

const leaderboard = useMemo(() => {
  return buildLeaderboard(computedResults.playerLedger, { players });
}, [computedResults, players]);

const skinsConfig = useMemo(() => ({
  skinsType,
  skinsGross,
  skinValueAmount: Number(skinValueAmount) || 5,
  skinCarryover,
  skinBirdie,
  skinBirdieDoubleCarryover,
  potType,
  potDonation: Number(potDonation) || 10,
  potBaseUnit: Number(potBaseUnit) || 1,
}), [skinsType, skinsGross, skinValueAmount, skinCarryover,
     skinBirdie, skinBirdieDoubleCarryover, potType, potDonation, potBaseUnit]);

const skinsResults = useMemo(() => {
  if (!skinsEnabled || !activePlayers.length) return null;
  try {
    return settleSkinsRound({ players: activePlayers, scores, course, handicapMode, skinsConfig });
  } catch { return null; }
}, [skinsEnabled, activePlayers, scores, course, handicapMode, skinsConfig]);

const roundSummaryRows = activePlayers.map((player) => {
  let netTotal = 0;

  const gameTotals = teamGames.map((game, gameIndex) => {
    const gameResult = teamGameResults.find(
      (result) => result.index === gameIndex
    );

    const selection = getTeamGameSelection(gameIndex);
    let total = 0;

    (gameResult?.matches || []).forEach((matchup) => {
      const parts = matchup.label.split(" ");
      const teamAKey = `team${parts[1] || ""}`.toLowerCase();
      const teamBKey = `team${parts[4] || ""}`.toLowerCase();

      const teamAPlayers = selection?.[teamAKey] || [];
      const teamBPlayers = selection?.[teamBKey] || [];

      const units = getMatchUnits(matchup.result);

      if (teamAPlayers.includes(player.id)) total += units;
      if (teamBPlayers.includes(player.id)) total -= units;
    });

    netTotal += total;

    return total;
  });

  return {
    playerId: player.id,
    name: player.name,
    gameTotals,
    netTotal,
  };
});

  function saveSetup() {
    try {
      const setup = {
        mode,
        allPlayers,
        course,
        handicapMode,
        teamGameUnitAmount,
        teamGames,
      };

      localStorage.setItem(STORAGE_KEY, JSON.stringify(setup));
      setSetupMessage("Setup saved.");
    } catch (error) {
      setSetupMessage("Could not save setup.");
    }
  }

  function loadSetup() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) {
        setSetupMessage("No saved setup found.");
        return;
      }

      const setup = JSON.parse(raw);

      if (setup.mode) setMode(setup.mode);
      if (Array.isArray(setup.allPlayers)) setAllPlayers(setup.allPlayers);
      if (setup.course) setCourse(setup.course);      
      if (setup.handicapMode) setHandicapMode(setup.handicapMode);
      if (typeof setup.teamGameUnitAmount === "number") {
        setTeamGameUnitAmount(setup.teamGameUnitAmount);
      }
      if (Array.isArray(setup.teamGames)) {
        setTeamGames(
  setup.teamGames.map((game, index) => ({
    id: game.id || `team-game-${Date.now()}-${index}`,
    holes: Number(game.holes) || 6,
    pressTrigger: Number(game.pressTrigger) || 1,
    birdieEnabled: !!game.birdieEnabled,
    birdieBet: Number(game.birdieBet) || 0,
    teams: game.teams || {},
  }))
);
      } else {
        setTeamGames([
          createDefaultTeamGame(1),
          createDefaultTeamGame(2),
          createDefaultTeamGame(3),
        ]);
      }

      setMatches([]);
      // Consolidated (Aug 2026) - same gap class as handleLoadTemplate and
      // the round 1902/8466 bug: this only cleared scores/wolfHoles/
      // lastHoleSaved/currentHole, never roundCode, AUTO_ROUND_KEY, or
      // teamGames[].teams.
      clearRoundIdentityState({ clearTeamAssignments: false });
      setSetupMessage("Setup loaded. Round data reset.");
    } catch (error) {
      setSetupMessage("Could not load setup.");
    }
  }

function loadLastRound() {
  try {
    const raw = localStorage.getItem(LAST_ROUND_KEY);
    if (!raw) {
      setSetupMessage("No saved round found.");
      return;
    }

    const round = JSON.parse(raw);

    if (round.mode) setMode(round.mode);
    if (Array.isArray(round.allPlayers)) setAllPlayers(round.allPlayers);
    if (round.course) setCourse(round.course);
    if (round.scores) setScores(round.scores);
    if (round.handicapMode) setHandicapMode(round.handicapMode);
    if (round.handicapDistribution) setHandicapDistribution(round.handicapDistribution);
  if (round.groupHandicapOverride != null) setGroupHandicapOverride(round.groupHandicapOverride);
  if (round.groupHandicapMode) setGroupHandicapMode(round.groupHandicapMode);
  if (round.customSegmentStrokes) setCustomSegmentStrokes(round.customSegmentStrokes);
    if (typeof round.enableTeamGame === "boolean") setEnableTeamGame(round.enableTeamGame);
    if (round.teamGameFormat) setTeamGameFormat(round.teamGameFormat);
    if (round.teamMatchConfig) setTeamMatchConfig(prev => ({ ...prev, ...round.teamMatchConfig }));
    setNoPar3TeamGame(!!round.noPar3TeamGame);
    if (round.teamGameUnitAmount != null && !isNaN(Number(round.teamGameUnitAmount))) setTeamGameUnitAmount(Number(round.teamGameUnitAmount));
    setPressTrigger(Number(round.pressTrigger || 1));
    setBirdiesEnabled(!!round.birdiesEnabled);
    setToyRule(!!round.toyRule);
    setBirdieBetAmount(Number(round.birdieBetAmount || 5));
    if (typeof round.skinsEnabled === "boolean") setSkinsEnabled(round.skinsEnabled);
    if (round.skinsType) setSkinsType(round.skinsType);
    if (typeof round.skinsGross === "boolean") setSkinsGross(round.skinsGross);
    if (round.skinValueAmount != null) setSkinValueAmount(Number(round.skinValueAmount));
    if (typeof round.skinCarryover === "boolean") setSkinCarryover(round.skinCarryover);
    if (typeof round.skinBirdie === "boolean") setSkinBirdie(round.skinBirdie);
    if (typeof round.skinBirdieDoubleCarryover === "boolean") setSkinBirdieDoubleCarryover(round.skinBirdieDoubleCarryover);
    if (round.potType) setPotType(round.potType);
    if (round.potDonation != null) setPotDonation(Number(round.potDonation));
    if (round.potBaseUnit != null) setPotBaseUnit(Number(round.potBaseUnit));

    if (Array.isArray(round.teamGames)) {
      setTeamGames(
        round.teamGames.map((game, index) => ({
          id: game.id || `team-game-${Date.now()}-${index}`,
          holes: Number(game.holes) || 6,
          pressTrigger: Number(game.pressTrigger) || 1,
          birdieEnabled: !!game.birdieEnabled,
          birdieBet: Number(game.birdieBet) || 0,
          teams: game.teams || {},
        }))
      );
    }
    if (Array.isArray(round.matches)) setMatches(round.matches);
    if (round.wolfHoles) setWolfHoles(round.wolfHoles);
    setCurrentHole(Number(round.currentHole || 1));
    setLastHoleSaved(round.lastHoleSaved ?? null);
  setCompletedAt(round.completedAt ?? null);

    if (["setup", "live", "results"].includes(round.screen)) setScreen(round.screen);

    setSetupMessage("Last round loaded.");
  } catch (error) {
    setSetupMessage("Could not load last round.");
  }
}

function saveLastRound() {
  try {
    const round = {
  mode,
  allPlayers,
  course,
  scores,
  handicapMode,
  teamGameUnitAmount,
  pressTrigger,
  birdiesEnabled,
  birdieBetAmount,
  toyRule,
  teamGames,
  matches,
};

    localStorage.setItem(LAST_ROUND_KEY, JSON.stringify(round));
    setSetupMessage("Last round saved.");
  } catch (error) {
    setSetupMessage("Could not save last round.");
  }
}

// Finish round is the ONLY way a round becomes complete. The round covers the
// holes played from the start hole to the last hole scored (in play order, so
// 16,17,18,1,2,3 is a valid round). Blank holes inside that span are flagged,
// and the scorekeeper can still finish anyway.
const roundStartHole = Number(teamGames[0]?.startHole) || 1;
// A round is "in progress" on this phone when it has scores, isn't finished,
// and this phone is the host (joined phones keep their own Start Round behavior).
const roundInProgress =
  !!roundCode && completedAt == null && Object.keys(scores).length > 0 && !isFinalRecord && !isJoiner;
// After the teams for the next game are picked (Choose Teams flow), go straight
// back to Live at that game's first hole. No extra button.
useEffect(() => {
  if (screen !== "setup" || pendingNextGameIndex == null) return;
  if (!hasValidTeamSetup()) return;
  const range = getTeamGameRange(teamGames, pendingNextGameIndex);
  setPendingNextGameIndex(null);
  setCurrentHole(range.start);
  setScreen("live");
}, [screen, pendingNextGameIndex, teamGames]); // eslint-disable-line react-hooks/exhaustive-deps
// True once all 18 holes have a score for every active player. This only
// prompts the scorekeeper. It never finishes the round by itself, so loading
// an old round can't trigger a completion email.
const playedHolesForPrompt = getPlayedHoles(scores, activePlayers, roundStartHole);
const roundFullyScored =
  !completedAt &&
  !joinedViewOnly &&
  !isFinalRecord &&
  playedHolesForPrompt.length === 18 &&
  !playedHolesForPrompt.some((h) => activePlayers.some((p) => !Number.isFinite(scores?.[h]?.[p.id])));

function finishRound() {
  const played = getPlayedHoles(scores, activePlayers, roundStartHole);
  if (played.length === 0) {
    alert("No scores entered yet, so there is nothing to finish.");
    return;
  }

  const missingHoles = played.filter((h) =>
    activePlayers.some((p) => !Number.isFinite(scores?.[h]?.[p.id]))
  );
  if (missingHoles.length > 0) {
    const ok = window.confirm(
      `Hole${missingHoles.length > 1 ? "s" : ""} ${missingHoles.join(", ")} ${missingHoles.length > 1 ? "have" : "has"} no scores. Finish anyway?`
    );
    if (!ok) return;
  }

  setCompletedAt(new Date().toISOString());

  const today = new Date();
  const monthDay = today.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const autoName = course?.name ? `${monthDay} - ${course.name}` : `${monthDay} Round`;
  setRoundSaveName(roundName || autoName);
  setShowRoundCompleteModal(true);

  // Completion email: only when every hole through the last one played has
  // real scores. Otherwise log it and skip the email, same as before.
  if (missingHoles.length > 0) {
    const playerNames = activePlayers.map(p => p.name).filter(Boolean);
    logIncompleteRoundCompletion({ roundCode, missingHoles, playerNames });
  } else {
    notifyRound("completed", roundCode);
  }
}

const buildCurrentRoundSnapshot = useCallback(() => {
    return {
    savedAt: new Date().toISOString(),
    roundName,
    mode,
    allPlayers,
    course,
    scores,
    handicapMode,
    handicapDistribution,
    groupHandicapOverride,
    groupHandicapMode,
    customSegmentStrokes,
    enableTeamGame,
    teamGameFormat,
    teamMatchConfig,
    noPar3TeamGame,
    teamGameUnitAmount,
    pressTrigger,
    birdiesEnabled,
    birdieBetAmount,
    toyRule,
    skinsEnabled,
    skinsType,
    skinsGross,
    skinValueAmount,
    skinCarryover,
    skinBirdie,
    skinBirdieDoubleCarryover,
    potType,
    potDonation,
    potBaseUnit,
    teamGames,
    matches,
    wolfHoles,
    screen: ["setup","live","results"].includes(screen) ? screen : "results",
    currentHole,
    lastHoleSaved,
    completedAt,
  };
}, [
  roundName,
  mode,
  allPlayers,
  course,
  scores,
  handicapMode,
  handicapDistribution,
  groupHandicapOverride,
  groupHandicapMode,
  customSegmentStrokes,
  enableTeamGame,
  teamGameFormat,
  teamMatchConfig,
  noPar3TeamGame,
  teamGameUnitAmount,
  pressTrigger,
  birdiesEnabled,
  birdieBetAmount,
  toyRule,
  skinsEnabled,
  skinsType,
  skinsGross,
  skinValueAmount,
  skinCarryover,
  skinBirdie,
  skinBirdieDoubleCarryover,
  potType,
  potDonation,
  potBaseUnit,
  teamGames,
  matches,
  wolfHoles,
  screen,
  currentHole,
  lastHoleSaved,
  completedAt,
]);

function applyRoundSnapshot(round, successMessage = "Round loaded.", skipScreen = false) {
  if (!isUsableRoundSnapshot(round)) {
    setSetupMessage("Saved round data was not usable and was ignored.");
    return false;
  }
  // A background refresh must not replace scores this phone hasn't saved yet.
  if (skipScreen && unsavedRef.current) return false;

  // Never let a background sync overwrite MORE holes with FEWER holes
  if (skipScreen) {
    const incomingHoles = Object.keys(round.scores || {}).length;
    const currentHoles = Object.keys(scores || {}).length;
    if (incomingHoles < currentHoles) {
      return false;
    }
  }

  // Guard: never overwrite local state while user is actively entering a score
  if (skipScreen && isEnteringScore.current) return false;

  // Guard: don't apply a sync within 3 seconds of a local save (debounce hasn't pushed yet)
  if (skipScreen && lastLocalSaveAt.current && Date.now() - lastLocalSaveAt.current < 3000) return false;

  if (round.mode) setMode(round.mode);
  if (Array.isArray(round.allPlayers)) setAllPlayers(round.allPlayers);
  // Don't overwrite course during background syncs if round is already in progress
  const roundInProgress = lastHoleSaved !== null || Object.keys(scores).length > 0;
  if (round.course && (!skipScreen || !roundInProgress)) setCourse(round.course);
  if (round.scores) setScores(round.scores);
  if (round.handicapMode) setHandicapMode(round.handicapMode);
  if (round.handicapDistribution) setHandicapDistribution(round.handicapDistribution);
  if (round.groupHandicapOverride != null) setGroupHandicapOverride(round.groupHandicapOverride);
  if (round.groupHandicapMode) setGroupHandicapMode(round.groupHandicapMode);
  if (round.customSegmentStrokes) setCustomSegmentStrokes(round.customSegmentStrokes);
  if (typeof round.enableTeamGame === "boolean") setEnableTeamGame(round.enableTeamGame);
  if (round.teamGameFormat) setTeamGameFormat(round.teamGameFormat);
  if (round.teamMatchConfig) setTeamMatchConfig(prev => ({ ...prev, ...round.teamMatchConfig }));
  if (round.wolfHoles) setWolfHoles(round.wolfHoles);
  setNoPar3TeamGame(!!round.noPar3TeamGame);
  if (round.teamGameUnitAmount != null && !isNaN(Number(round.teamGameUnitAmount))) setTeamGameUnitAmount(Number(round.teamGameUnitAmount));

  setPressTrigger(Number(round.pressTrigger || 1));
  setBirdiesEnabled(!!round.birdiesEnabled);
  setToyRule(!!round.toyRule);
  setBirdieBetAmount(Number(round.birdieBetAmount || 5));

  setTeamGames(prev => {
    const restored = round.teamGames.map((game, index) => ({
      id: game.id || `team-game-${Date.now()}-${index}`,
      holes: Number(game.holes) || 6,
      pressTrigger: Number(game.pressTrigger) || 1,
      birdieEnabled: !!game.birdieEnabled,
      birdieBet: Number(game.birdieBet) || 0,
      teams: game.teams || {},
    }));
    // If syncing in background (skipScreen), never overwrite teams that are already set
    if (skipScreen) {
      return restored.map((game, i) => {
        const prevGame = prev[i];
        const prevTeams = prevGame?.teams || {};
        const hasExistingTeams = Object.values(prevTeams).some(t => Array.isArray(t) && t.some(Boolean));
        const hasRestoredTeams = Object.values(game.teams || {}).some(t => Array.isArray(t) && t.some(Boolean));
        return hasExistingTeams && !hasRestoredTeams ? { ...game, teams: prevTeams } : game;
      });
    }
    return restored;
  });

  // Only overwrite matches if snapshot has same or more (prevents stale sync wiping local additions)
  if (Array.isArray(round.matches)) {
    setMatches(prev =>
      skipScreen && round.matches.length < prev.length ? prev : round.matches
    );
  }
  setCurrentHole(Number(round.currentHole || 1));
  setLastHoleSaved(round.lastHoleSaved ?? null);
  setCompletedAt(round.completedAt ?? null);
  // Background refreshes (skipScreen) must not wipe an open Choose Teams
  // request, or the "auto-focus to Game N" jump is lost.
  if (!skipScreen) {
    setPendingNextGameIndex(null);
    setFocusGameTarget(null);
  }
  setShowProjectedSettlement(false);

  if (!skipScreen && ["setup", "live", "results"].includes(round.screen)) {
    setScreen(round.screen);
  }

  setSetupMessage(successMessage);
  return true;
}

  // Save round from Results screen or Round Complete modal
  function saveRoundFromResults(nameOverride, toStats = saveToStats) {
    const today = new Date();
    const monthDay = today.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    const autoName = course?.name ? `${monthDay} - ${course.name}` : `${monthDay} Round`;
    const name = (nameOverride || roundName || roundSaveName || autoName).trim() || autoName;
    try {
      const snapshot = buildCurrentRoundSnapshot();
      const round = {
        id: createId('saved-round'),
        name,
        savedAt: new Date().toISOString(),
        data: snapshot,
      };
      const nextRounds = [round, ...savedRounds];
      setSavedRounds(nextRounds);
      localStorage.setItem(SAVED_ROUNDS_KEY, JSON.stringify(nextRounds));
      setSelectedSavedRoundId(round.id);
      setRoundName(name);

      // Push to Supabase stats if checked. CONFIRMED REAL BUG (Sep 2026):
      // this used to be .catch(() => {}) — a blocked write OR a genuine
      // network error both vanished with zero feedback, which is part of
      // what made a real post-round correction silently fail to persist
      // while the on-screen "Save Round" flow looked completely normal.
      // Reuses the same setSyncMessage line already used everywhere else
      // in the app for save feedback, rather than adding a new UI element.
      if (toStats && roundCode) {
        setSyncMessage("Saving final results...");
        saveRoundToStats(roundCode, { ...snapshot, roundName: name }, deviceId)
          .then((result) => {
            setSyncMessage(result.blocked
              ? "⚠️ Final save did not go through — this device may be behind. Refresh and try again before trusting these results."
              : "✓ Final results saved");
          })
          .catch(() => setSyncMessage("⚠️ Final save failed — check connection and try again"));
      }

      return true;
    } catch {
      return false;
    }
  }

function saveNamedRound() {
  const trimmedName = savedRoundName.trim();
  if (!trimmedName) {
    setSetupMessage("Enter a round name first.");
    return;
  }
  try {
    const round = {
      id: createId("saved-round"),
      name: trimmedName,
      savedAt: new Date().toISOString(),
      data: buildCurrentRoundSnapshot(),
    };

    const nextRounds = [round, ...savedRounds];
    setSavedRounds(nextRounds);
    localStorage.setItem(SAVED_ROUNDS_KEY, JSON.stringify(nextRounds));
    setSelectedSavedRoundId(round.id);
    setSetupMessage("Named round saved.");
  } catch (error) {
    setSetupMessage("Could not save named round.");
  }
}

function loadNamedRound() {
  if (!selectedSavedRoundId) {
    setSetupMessage("Select a saved round first.");
    return;
  }

  const selectedRound = savedRounds.find(
    (round) => round.id === selectedSavedRoundId
  );

  if (!selectedRound || !selectedRound.data) {
    setSetupMessage("Saved round not found.");
    return;
  }

  const round = selectedRound.data;

  try {
    if (round.mode) setMode(round.mode);
    if (Array.isArray(round.allPlayers)) setAllPlayers(round.allPlayers);
    if (round.course) setCourse(round.course);
    if (round.scores) setScores(round.scores);
    if (round.handicapMode) setHandicapMode(round.handicapMode);
    if (round.handicapDistribution) setHandicapDistribution(round.handicapDistribution);
  if (round.groupHandicapOverride != null) setGroupHandicapOverride(round.groupHandicapOverride);
  if (round.groupHandicapMode) setGroupHandicapMode(round.groupHandicapMode);
  if (round.customSegmentStrokes) setCustomSegmentStrokes(round.customSegmentStrokes);
    if (typeof round.enableTeamGame === "boolean") setEnableTeamGame(round.enableTeamGame);
    if (round.teamGameFormat) setTeamGameFormat(round.teamGameFormat);
    if (round.teamMatchConfig) setTeamMatchConfig(prev => ({ ...prev, ...round.teamMatchConfig }));
    setNoPar3TeamGame(!!round.noPar3TeamGame);
    if (round.teamGameUnitAmount != null && !isNaN(Number(round.teamGameUnitAmount))) setTeamGameUnitAmount(Number(round.teamGameUnitAmount));
    setPressTrigger(Number(round.pressTrigger || 1));
    setBirdiesEnabled(!!round.birdiesEnabled);
    setToyRule(!!round.toyRule);
    setBirdieBetAmount(Number(round.birdieBetAmount || 5));
    if (typeof round.skinsEnabled === "boolean") setSkinsEnabled(round.skinsEnabled);
    if (round.skinsType) setSkinsType(round.skinsType);
    if (typeof round.skinsGross === "boolean") setSkinsGross(round.skinsGross);
    if (round.skinValueAmount != null) setSkinValueAmount(Number(round.skinValueAmount));
    if (typeof round.skinCarryover === "boolean") setSkinCarryover(round.skinCarryover);
    if (typeof round.skinBirdie === "boolean") setSkinBirdie(round.skinBirdie);
    if (typeof round.skinBirdieDoubleCarryover === "boolean") setSkinBirdieDoubleCarryover(round.skinBirdieDoubleCarryover);
    if (round.potType) setPotType(round.potType);
    if (round.potDonation != null) setPotDonation(Number(round.potDonation));
    if (round.potBaseUnit != null) setPotBaseUnit(Number(round.potBaseUnit));

    if (Array.isArray(round.teamGames)) {
      setTeamGames(
        round.teamGames.map((game, index) => ({
          id: game.id || `team-game-${Date.now()}-${index}`,
          holes: Number(game.holes) || 6,
          pressTrigger: Number(game.pressTrigger) || 1,
          birdieEnabled: !!game.birdieEnabled,
          birdieBet: Number(game.birdieBet) || 0,
          teams: game.teams || {},
        }))
      );
    }
    if (Array.isArray(round.matches)) setMatches(round.matches);
    if (round.wolfHoles) setWolfHoles(round.wolfHoles);
    setCurrentHole(Number(round.currentHole || 1));
    setLastHoleSaved(round.lastHoleSaved ?? null);
  setCompletedAt(round.completedAt ?? null);

    if (["setup", "live", "results"].includes(round.screen)) setScreen(round.screen);

    setSetupMessage("Named round loaded.");
  } catch (error) {
    setSetupMessage("Could not load named round.");
  }
}

function deleteNamedRound() {
  if (!selectedSavedRoundId) {
    setSetupMessage("Select a saved round first.");
    return;
  }

  try {
    const nextRounds = savedRounds.filter(
      (round) => round.id !== selectedSavedRoundId
    );

    setSavedRounds(nextRounds);
    localStorage.setItem(SAVED_ROUNDS_KEY, JSON.stringify(nextRounds));
    setSelectedSavedRoundId("");
    setSetupMessage("Named round deleted.");
  } catch (error) {
    setSetupMessage("Could not delete named round.");
  }
}

// ── GROUP TEMPLATES ──────────────────────────────────────────────────────────

function buildTemplatePayload(templateName, isPublic) {
  return {
    id: "tmpl-" + Math.random().toString(36).slice(2, 10),
    name: templateName.trim(),
    is_public: !!isPublic,
    use_count: 0,
    players: allPlayers,
    course,
    game_config: {
      mode,
      handicapMode,
      handicapDistribution,
      groupHandicapOverride,
      groupHandicapMode,
      customSegmentStrokes,
      enableTeamGame,
      teamGameFormat,
      teamMatchConfig,
      teamGameUnitAmount,
      pressTrigger,
      birdiesEnabled,
      birdieBetAmount,
      toyRule,
      noPar3TeamGame,
      skinsEnabled,
      skinsType,
      skinsGross,
      skinValueAmount,
      skinCarryover,
      skinBirdie,
      skinBirdieDoubleCarryover,
      potType,
      potDonation,
      potBaseUnit,
      teamGames,
      matches,
    },
  };
}

async function handleSaveTemplate(templateName, isPublic) {
  if (!templateName.trim()) return;

  // Prompt to add course if not loaded
  if (!course?.name || !course?.pars?.length) {
    const proceed = window.confirm(
      "No course is selected. Templates with a course load fastest — tap Cancel to add a course first, or OK to save without one."
    );
    if (!proceed) return;
  }

  setTemplateStatus("saving");
  try {
    const payload = buildTemplatePayload(templateName, isPublic);
    const saved = await saveTemplate(payload, deviceId);
    setMyTemplates(prev => [saved || payload, ...prev.filter(t => t.id !== payload.id)]);
    setTemplateStatus("saved");
    setTimeout(() => setTemplateStatus(""), 3000);
  } catch {
    setTemplateStatus("error");
    setTimeout(() => setTemplateStatus(""), 3000);
  }
}

async function handleLoadTemplate(template) {
  const cfg = template.game_config || {};
  try {
    if (template.players) setAllPlayers(template.players);
    if (template.course?.name) setCourse(template.course);
    if (cfg.mode) setMode(cfg.mode);
    if (cfg.handicapMode) setHandicapMode(cfg.handicapMode);
    if (cfg.handicapDistribution) setHandicapDistribution(cfg.handicapDistribution);
    if (cfg.groupHandicapOverride != null) setGroupHandicapOverride(cfg.groupHandicapOverride);
    if (cfg.groupHandicapMode) setGroupHandicapMode(cfg.groupHandicapMode);
    if (cfg.customSegmentStrokes) setCustomSegmentStrokes(cfg.customSegmentStrokes);
    if (typeof cfg.enableTeamGame === "boolean") setEnableTeamGame(cfg.enableTeamGame);
    if (cfg.teamGameFormat) setTeamGameFormat(cfg.teamGameFormat);
    if (cfg.teamMatchConfig) setTeamMatchConfig(prev => ({ ...prev, ...cfg.teamMatchConfig }));
    if (typeof cfg.teamGameUnitAmount === "number") setTeamGameUnitAmount(cfg.teamGameUnitAmount);
    if (cfg.pressTrigger) { setPressTrigger(Number(cfg.pressTrigger)); setTeamGames(prev => prev.map(g => ({ ...g, pressTrigger: Number(cfg.pressTrigger) }))); }
    if (typeof cfg.birdiesEnabled === "boolean") setBirdiesEnabled(cfg.birdiesEnabled);
    if (typeof cfg.birdieBetAmount === "number") setBirdieBetAmount(cfg.birdieBetAmount);
    if (typeof cfg.toyRule === "boolean") setToyRule(cfg.toyRule);
    if (typeof cfg.noPar3TeamGame === "boolean") setNoPar3TeamGame(cfg.noPar3TeamGame);
    if (typeof cfg.skinsEnabled === "boolean") setSkinsEnabled(cfg.skinsEnabled);
    if (cfg.skinsType) setSkinsType(cfg.skinsType);
    if (typeof cfg.skinsGross === "boolean") setSkinsGross(cfg.skinsGross);
    if (typeof cfg.skinValueAmount === "number") setSkinValueAmount(cfg.skinValueAmount);
    if (typeof cfg.skinCarryover === "boolean") setSkinCarryover(cfg.skinCarryover);
    if (typeof cfg.skinBirdie === "boolean") setSkinBirdie(cfg.skinBirdie);
    if (typeof cfg.skinBirdieDoubleCarryover === "boolean") setSkinBirdieDoubleCarryover(cfg.skinBirdieDoubleCarryover);
    if (cfg.potType) setPotType(cfg.potType);
    if (typeof cfg.potDonation === "number") setPotDonation(cfg.potDonation);
    if (typeof cfg.potBaseUnit === "number") setPotBaseUnit(cfg.potBaseUnit);
    if (Array.isArray(cfg.teamGames)) setTeamGames(cfg.teamGames.map((g, i) => ({ id: g.id || `team-game-${Date.now()}-${i}`, holes: Number(g.holes) || 6, pressTrigger: Number(g.pressTrigger) || 1, teams: g.teams || {} })));
    if (Array.isArray(cfg.matches)) setMatches(cfg.matches);
    // Consolidated (Aug 2026) - was previously only clearing scores/
    // wolfHoles/lastHoleSaved/currentHole here, missing roundCode, the
    // AUTO_ROUND_KEY localStorage snapshot, and teamGames[].teams. Same
    // gap class as the round 1902/8466 bug, just via a different door.
    clearRoundIdentityState({ clearTeamAssignments: false });
    setLoadedTemplate(template);
    setSetupMessage(`Template "${template.name}" loaded — scores cleared.`);
    incrementTemplateUse(template.id).catch(() => {});
  } catch {
    setSetupMessage("Could not load template.");
  }
}

async function handleDeleteTemplate(templateId) {
  try {
    await deleteTemplate(templateId, deviceId);
    setMyTemplates(prev => prev.filter(t => t.id !== templateId));
  } catch {
    setSetupMessage("Could not delete template.");
  }
}

async function handleToggleTemplateVisibility(template) {
  const updated = { ...template, is_public: !template.is_public };
  try {
    await saveTemplate(updated, deviceId);
    setMyTemplates(prev => prev.map(t => t.id === template.id ? updated : t));
  } catch {
    setSetupMessage("Could not update template visibility.");
  }
}

async function handleUpdateTemplate(template) {
  try {
    const updated = {
      ...buildTemplatePayload(template.name, template.is_public),
      id: template.id,
      use_count: template.use_count || 0,
    };
    await saveTemplate(updated, deviceId);
    setMyTemplates(prev => prev.map(t => t.id === template.id ? updated : t));
    setSetupMessage(`Template "${template.name}" updated.`);
  } catch {
    setSetupMessage("Could not update template.");
  }
}

async function loadMyTemplates() {
  try {
    const templates = await fetchMyTemplates(deviceId);
    setMyTemplates(templates);
  } catch {
    // silently ignore
  }
}

function exportSavedRounds() {
  try {
    const exportData = {
      exportedAt: new Date().toISOString(),
      savedRounds,
    };

    const blob = new Blob([JSON.stringify(exportData, null, 2)], {
      type: "application/json",
    });

    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");

    link.href = url;
    link.download = `golf-saved-rounds-${new Date()
      .toISOString()
      .slice(0, 10)}.json`;

    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    URL.revokeObjectURL(url);

    setSetupMessage("Saved rounds exported.");
  } catch (error) {
    setSetupMessage("Could not export saved rounds.");
  }
}

function importSavedRounds(event) {
  const file = event.target.files?.[0];

  if (!file) return;

  const reader = new FileReader();

  reader.onload = () => {
    try {
      const parsed = JSON.parse(reader.result);

      const importedRounds = Array.isArray(parsed)
        ? parsed
        : parsed.savedRounds;

      if (!Array.isArray(importedRounds)) {
        setSetupMessage("Import file does not contain saved rounds.");
        return;
      }

      const mergedRounds = [...importedRounds, ...savedRounds];

      const dedupedRounds = mergedRounds.filter(
        (round, index, arr) =>
          round?.id &&
          index === arr.findIndex((item) => item.id === round.id)
      );

      setSavedRounds(dedupedRounds);
      localStorage.setItem(SAVED_ROUNDS_KEY, JSON.stringify(dedupedRounds));

      setSetupMessage(`Imported ${importedRounds.length} saved rounds.`);
      event.target.value = "";
    } catch (error) {
      setSetupMessage("Could not import saved rounds.");
    }
  };

  reader.readAsText(file);
}

async function resetSetup() {
  setMode("5p");
  setAllPlayers(createDefaultAllPlayers());
  setCourse(createDefaultCourse());
  setHandicapMode("relative");
  setTeamGameUnitAmount(5);
  setBirdiesEnabled(false);
  setBirdieBetAmount(5);
  setMatches([]);
  setTeamGameFormat("press");
  setLoadedTemplate(null);
  setTeamMatchConfig({
    matchPlayFront: true, matchPlayBack: true, matchPlayTotal: true,
    strokeScoring: "net", strokePayoutMode: "winloss", strokeCombined: false,
    strokeFront: false, strokeBack: false, strokeTotal: true,
    teamBirdiesEnabled: false,
    teamBirdieBetAmount: 5,
    teamToyRule: false,
    wolfSettlementStyle: "pooled",
  });
  setTeamGames([
    createDefaultTeamGame(1),
    createDefaultTeamGame(2),
    createDefaultTeamGame(3),
  ]);
  setFocusGameTarget(null);
  setScreen("setup");
  setRoundName("");
  setIsJoiner(false);
  localStorage.removeItem("golf-betting-is-joiner-v1");
  setIsFinalRecord(false);
  setFinalRecordOriginalCode(null);
  localStorage.removeItem("golf-betting-is-final-record-v1");
  localStorage.removeItem("golf-betting-final-record-original-v1");
  // Consolidated (Aug 2026) - this used to hand-roll the exact same
  // clearing logic now shared with every other "start fresh" entry
  // point. Must run BEFORE the fresh code below, since this sets
  // roundCode back to null - doing it after would wipe out the new code
  // that was just generated.
  clearRoundIdentityState();
  setRoundCode(await generateUniqueRoundCode());
  setSetupMessage("Setup reset.");
}

  function setScore(hole, playerId, value) {
    const next = value === "" ? null : Number(value);
    if (value !== "" && !Number.isFinite(next)) return;

    unsavedRef.current = true;
    lastLocalSaveAt.current = Date.now(); // mark local edit time for sync guard

    setScores((prev) => ({
      ...prev,
      [hole]: {
        ...prev[hole],
        [playerId]: next,
      },
    }));

    // Write directly to localStorage at the source of every score change —
    // this is the one place ALL score edits flow through (live entry AND
    // retroactive edits from Results via onUpdateScore), so protecting it
    // here covers every path at once instead of patching each call site
    // individually. Confirmed via live testing: the background autosave
    // effect can miss a specific update even though the live app state was
    // correct the whole time. Uses the functional updater above for the
    // actual React state (safest against rapid successive calls), and a
    // separately-computed value here for the write — even in the rare case
    // this write is one keystroke behind, the very next keystroke's write
    // catches up completely, since every change writes fresh.
    if (roundCode) {
      const nextScores = {
        ...scores,
        [hole]: { ...scores[hole], [playerId]: next },
      };
      safeMergeWriteJsonStorage(AUTO_ROUND_KEY, { scores: nextScores }, buildCurrentRoundSnapshot);
    }
  }

  function updateCoursePar(index, value) {
   if (value === "") {
    setCourse((prev) => {
      const pars = [...prev.pars];
      pars[index] = "";
      return { ...prev, pars };
    });
    return;
  }

  const num = Number(value);
  if (!Number.isFinite(num)) return;

  const clamped = Math.min(6, Math.max(3, num));

  setCourse((prev) => {
    const pars = [...prev.pars];
    pars[index] = clamped;
    return { ...prev, pars };
  });
}

  function updateCourseHcp(index, value) {
   if (value === "") {
    setCourse((prev) => {
      const hcp = [...prev.hcp];
      hcp[index] = "";
      return { ...prev, hcp };
    });
    return;
  }

  const num = Number(value);
  if (!Number.isFinite(num)) return;

  const clamped = Math.min(18, Math.max(1, num));

  setCourse((prev) => {
    const hcp = [...prev.hcp];
    hcp[index] = clamped;
    return { ...prev, hcp };
  });
}

  function updateCourseName(value) {
    setCourse((prev) => ({
      ...prev,
      name: autoCapitalize(value),
    }));
  }

  const totalHoles = teamGames.reduce(
    (sum, game) => sum + (Number(game.holes) || 0),
    0
  );



useEffect(() => {
  if (!setupMessage) return;

  const timer = setTimeout(() => {
    setSetupMessage("");
  }, 2500);

  return () => clearTimeout(timer);
}, [setupMessage]);

// WOLF: "Spread" handicap distribution is a 6/6/6-specific concept and
// doesn't apply to Wolf at all. If it's left set from a prior format or a
// loaded template (e.g. a Biro 6/6/6 template loaded, then switched to
// Wolf), force it back to standard — this fires regardless of WHICH path
// set the stale value, rather than patching each entry point individually.
useEffect(() => {
  if (teamGameFormat === "wolf" && handicapDistribution === "spread") {
    setHandicapDistribution("standard");
  }
}, [teamGameFormat, handicapDistribution]);

useEffect(() => {
  try {
    const raw = localStorage.getItem(SAVED_ROUNDS_KEY);
    if (!raw) return;

    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      setSavedRounds(parsed);
    }
  } catch (error) {
    // ignore load failures
  }
}, []);

// CRITICAL_GUARDS.md Guard #41: checks a snapshot about to be applied at
// mount for staleness; if stale, gates it behind the stale-round
// interstitial instead of applying it, and returns true so the caller
// skips its normal follow-up (roundCode/justRestoredRef/etc — the gate's
// resolve handler runs those once the person acknowledges). Returns false
// (nothing gated) for a live/current round, which is the normal case.
function gateOrApplySnapshot(snapshotData, successMessage, remoteUpdatedAt, code) {
  const staleInfo = getStaleCompletedRoundInfo(snapshotData, remoteUpdatedAt);
  if (staleInfo) {
    setStaleRoundGate({ snapshot: snapshotData, successMessage, code, ...staleInfo });
    setScreen("stale-gate");
    return true;
  }
  applyRoundSnapshot(snapshotData, successMessage);
  return false;
}

useEffect(() => {
  // Restore isJoiner state from localStorage (survives iOS Safari page reload)
  if (localStorage.getItem("golf-betting-is-joiner-v1") === "true") {
    setIsJoiner(true);
  }
  // Same reasoning for isFinalRecord (Sep 2026): without this, refreshing
  // the page while reviewing a final record would silently drop back to
  // normal autosave-enabled behavior — reintroducing exactly the kind of
  // silent-write risk Final Final exists to eliminate.
  if (localStorage.getItem("golf-betting-is-final-record-v1") === "true") {
    setIsFinalRecord(true);
    setFinalRecordOriginalCode(localStorage.getItem("golf-betting-final-record-original-v1") || null);
  }

  const round = safeReadJsonStorage(AUTO_ROUND_KEY, null);

  if (round && isUsableRoundSnapshot(round)) {
    const savedRoundCode = localStorage.getItem(ROUND_CODE_KEY);
    const gated = gateOrApplySnapshot(round, "Autosaved round restored.", null, savedRoundCode);
    if (!gated) {
      if (savedRoundCode) setRoundCode(savedRoundCode);
      justRestoredRef.current = true;
      restoreTimeRef.current = Date.now();
    }

    // CRITICAL: After restoring from localStorage, verify against Supabase.
    // If Supabase has newer data (higher lastHoleSaved), apply it instead
    // to prevent stale local data from overwriting a completed round.
    // Skipped entirely if the local snapshot was already gated above —
    // the gate's own resolve handler is the single source of truth for
    // what gets applied once the person acknowledges it.
    if (savedRoundCode && !gated) {
      // The server version this phone last saved or restored, read before
      // the fetch below (fetchRound does not change this saved record).
      const rememberedAtStart = getRememberedUpdatedAt(savedRoundCode);
      fetchRound(savedRoundCode)
        .then(result => {
          // CRITICAL: this fetch was kicked off for savedRoundCode at
          // MOUNT time. If the person has since reset and started a
          // genuinely new round (a real, confirmed scenario — round
          // 7472, Aug 2026), roundCodeRef.current will have moved on to
          // a different code by the time this resolves. Applying stale
          // data at that point would silently overwrite the new round
          // with an unrelated old one's scores. Refuse if it's stale.
          if (roundCodeRef.current !== savedRoundCode) return;
          if (result?.data) {
            // Dec 2026: if the server copy changed since this phone last
            // saved or restored it, take the server copy. Hole count and
            // scores can't see changes like deleted matches or a finished
            // round, so the checks below would keep the old copy and save
            // it back over the change.
            if (result.updated_at && result.updated_at !== rememberedAtStart) {
              rememberUpdatedAt(savedRoundCode, result.updated_at);
              gateOrApplySnapshot(result.data, "Updated from cloud ☁️", result.updated_at, savedRoundCode);
              return;
            }
            const remoteHole = result.data.lastHoleSaved ?? -1;
            const localHole = round.lastHoleSaved ?? -1;
            if (remoteHole > localHole) {
              // Remote is further ahead — use it
              gateOrApplySnapshot(result.data, "Cloud data is newer — restored from cloud ☁️", result.updated_at, savedRoundCode);
            } else if (remoteHole === localHole && remoteHole >= 0) {
              // Same progress — compare scores. Remote wins on conflict.
              const remoteScores = JSON.stringify(result.data.scores || {});
              const localScores = JSON.stringify(round.scores || {});
              if (remoteScores !== localScores) {
                gateOrApplySnapshot(result.data, "Cloud data restored ☁️", result.updated_at, savedRoundCode);
              }
            }
          }
        })
        .catch(() => {})
        .finally(() => setAutoRestoreComplete(true));
    } else {
      setAutoRestoreComplete(true);
    }
  } else {
    // Try saved code first
    const savedCode = localStorage.getItem(ROUND_CODE_KEY);
    if (savedCode) {
      fetchRound(savedCode)
        .then(result => {
          // Same guard as above — refuse if the person has since reset
          // or started a different round while this was in flight.
          if (roundCodeRef.current !== null && roundCodeRef.current !== savedCode) return;
          if (result?.data && isUsableRoundSnapshot(result.data)) {
            const gated = gateOrApplySnapshot(result.data, "Round restored from cloud ☁️", result.updated_at, savedCode);
            if (!gated) {
              justRestoredRef.current = true;
              restoreTimeRef.current = Date.now();
              setRoundCode(savedCode);
            }
          } else {
            // Code exists but stale — show recent rounds picker
            return fetchRecentRounds().then(rounds => {
              if (rounds.length > 0) {
                setRecentRounds(rounds);
                setShowRecentRounds(true);
              }
            });
          }
        })
        .catch(() => {
          // Fetch recent rounds as fallback
          if (roundCodeRef.current !== null && roundCodeRef.current !== savedCode) return; // stale — round changed while in flight
          fetchRecentRounds().then(rounds => {
            if (rounds.length > 0) {
              setRecentRounds(rounds);
              setShowRecentRounds(true);
            }
          }).catch(() => {});
        })
        .finally(() => setAutoRestoreComplete(true));
    } else {
      // No saved code — check for recent rounds
      fetchRecentRounds()
        .then(rounds => {
          // If the person has since started typing into a new round
          // (roundCode is no longer null), don't interrupt them with an
          // unrelated "recent rounds" picker popping up mid-setup.
          if (roundCodeRef.current !== null) return;
          if (rounds.length > 0) {
            setRecentRounds(rounds);
            setShowRecentRounds(true);
          }
        })
        .catch((err) => { console.log("Fetch error:", err); })
        .finally(() => setAutoRestoreComplete(true));
    }
  }
}, []); // eslint-disable-line react-hooks/exhaustive-deps
// NOT a simple fix: wants gateOrApplySnapshot added, but that's a plain
// function recreated every render, not memoized. Adding it directly
// would turn this mount-ONCE effect into one that reruns on every
// render — a major behavioral change to the exact function this
// session's stale-fetch fixes depend on. A real fix means wrapping
// gateOrApplySnapshot (and the applyRoundSnapshot it calls internally)
// in properly-scoped useCallback first. Backlogged as its own careful,
// dedicated pass — not safe to rush at the end of this session.
useEffect(() => {
  if (roundCode) {
    localStorage.setItem(ROUND_CODE_KEY, roundCode);
  }
}, [roundCode]);

const justRestoredRef = useRef(false);
const restoreTimeRef = useRef(0);

useEffect(() => {
  if (!autoRestoreComplete) return;
  if (!roundCode) return;
  // Skip writes for 1.5 seconds after restore to let all state fully hydrate
  if (Date.now() - restoreTimeRef.current < 1500) return;

  // scores, wolfHoles, currentHole, and lastHoleSaved are EXCLUDED here on
  // purpose — those 4 fields are now exclusively owned by setScore,
  // updateWolfHole, and onSaveHole's own direct merge-writes. This effect
  // used to include them via a full buildCurrentRoundSnapshot() rebuild,
  // which meant its own closure (potentially stale during fast
  // back-to-back entry) could win a race against those more targeted,
  // more current writes and silently regress data they'd already gotten
  // right. This effect now only ever touches the slower-changing fields
  // below, so the two mechanisms can never fight each other over the same
  // fields again.
  const fullSnapshot = buildCurrentRoundSnapshot();
  const rest = { ...fullSnapshot };
  delete rest.scores;
  delete rest.wolfHoles;
  delete rest.currentHole;
  delete rest.lastHoleSaved;
  safeMergeWriteJsonStorage(AUTO_ROUND_KEY, rest, buildCurrentRoundSnapshot);
}, [
  autoRestoreComplete,
  roundCode,
  mode,
  allPlayers,
  course,
  scores,
  handicapMode,
  enableTeamGame,
  teamGameUnitAmount,
  pressTrigger,
  birdiesEnabled,
  birdieBetAmount,
  toyRule,
  teamGames,
  matches,
  screen,
  currentHole,
  lastHoleSaved,
  buildCurrentRoundSnapshot,
]);

// Auto-sync to Supabase whenever scores, matches, or team assignments
// change (debounced 800ms). Only runs when a round code exists (i.e.
// Start Round was tapped).
//
// CONFIRMED REAL BUG (Aug 2026): matches and teamGames were never listed
// here directly — the assumption was that depending on
// buildCurrentRoundSnapshot alone was enough, since IT depends on both.
// In practice, adding 1v1 matches without also touching a score never
// triggered a sync at all — a live round on the course had 6 real 1v1
// matches sitting only in local state, completely absent from Supabase
// (confirmed directly: `matches: []` in the database while local state
// had 6 real entries). A second device joining the same round code saw
// only the team game, nothing else. Listing both explicitly here closes
// the gap regardless of whether the indirect dependency chain through
// buildCurrentRoundSnapshot was actually propagating correctly.
const syncTimerRef = useRef(null);
// CONFIRMED REAL BUG (Aug 2026): the host's own app never re-fetches
// from the server once mounted — it only ever pushes local state
// outward via autosave. If the app was already open before a
// server-side correction was made (e.g. a direct database fix applied
// while the tab sat open), the host had no way to ever learn about it —
// every subsequent autosave silently re-sent whatever stale value was
// already sitting in memory from mount, overwriting the correction on
// every single score save. Reproduced directly: round 7880, teamGames
// holes reverted to 6 repeatedly despite a confirmed-correct SQL fix,
// specifically because the app was already loaded before the fix ran.
// Fix: before the very first autosave of a session specifically, fetch
// the current server state once and prefer its teamGames if different
// from what's in local state — narrow and one-time, not a general
// polling reconciliation, since teamGames rarely changes during live
// play unlike scores, which change constantly and shouldn't be
// second-guessed against the server on every single save.
const hasReconciledTeamGamesRef = useRef({});
useEffect(() => {
  // Final Final (Sep 2026): a final record's autosave is disabled
  // entirely, not just guarded — the whole point is that nothing writes
  // to it except an explicit "Save Edits to New Version" action. This is
  // also enforced server-side (shouldBlockRoundWrite unconditionally
  // rejects any write to a record tagged isFinalRecord), so this is a UX
  // improvement (no pointless sync attempts/spinners) on top of a
  // guarantee that already holds even if this check were ever missed.
  if (!roundCode || !autoRestoreComplete || isFinalRecord || joinedViewOnly) return;

  clearTimeout(syncTimerRef.current);
  syncTimerRef.current = setTimeout(async () => {
    try {
      setIsSyncing(true);
      if (!hasReconciledTeamGamesRef.current[roundCode]) {
        hasReconciledTeamGamesRef.current[roundCode] = true;
        try {
          const remote = await fetchRound(roundCode);
          const remoteTeamGames = remote?.data?.teamGames;
          if (Array.isArray(remoteTeamGames) && JSON.stringify(remoteTeamGames) !== JSON.stringify(teamGames)) {
            setTeamGames(remoteTeamGames);
            return; // this state change re-triggers the effect with the reconciled value — let that save instead of this stale one
          }
        } catch {
          // couldn't verify — proceed with local state rather than block saving
        }
      }
      const saveResult = await shareRoundWithDevice(roundCode, buildCurrentRoundSnapshot(), deviceId);
      console.log("[DIAG] autosave write firing, teamGames:", JSON.stringify(teamGames), "roundCode:", roundCode);
      if (saveResult.blocked) {
        // CONFIRMED REAL BUG (Sep 2026): this used to show "Synced ✓" here
        // unconditionally, whether the write actually happened or was
        // silently rejected — see shareRoundWithDevice. Now it's visible.
        setSyncMessage("⚠️ Edit not saved — this device may be behind. Refresh before continuing.");
      } else {
        unsavedRef.current = false;
        setSyncMessage(`Synced ✓`);
        setTimeout(() => setSyncMessage(`Code: ${roundCode}`), 2000);
      }
    } catch {
      setSyncMessage("Sync failed");
    } finally {
      setIsSyncing(false);
    }
  }, 800);

  return () => clearTimeout(syncTimerRef.current);
}, [scores, matches, teamGames, roundCode, autoRestoreComplete, buildCurrentRoundSnapshot, deviceId, isFinalRecord, joinedViewOnly, completedAt]);

// Cleanup sync channel on unmount
useEffect(() => {
  return () => {
    if (syncChannel) unsubscribeFromRound(syncChannel);
  };
}, [syncChannel]);

// Re-fetch from Supabase when tab becomes visible — joiner only
// (host relies on realtime subscription; firing for host risks overwriting mid-entry scores)
useEffect(() => {
  function handleVisibilityChange() {
    if (document.visibilityState === "visible" && roundCode && isJoiner) {
      const fetchedFor = roundCode;
      fetchRound(roundCode)
        .then(result => {
          if (roundCodeRef.current !== fetchedFor) return; // stale — round changed while in flight
          if (result?.data) {
          if (!lastSyncedAt.current || result.updated_at > lastSyncedAt.current) {
            lastSyncedAt.current = result.updated_at;
            applyRoundSnapshot(result.data, undefined, true);
          }
        }
        })
        .catch(() => {});
    }
  }
  document.addEventListener("visibilitychange", handleVisibilityChange);
  return () => document.removeEventListener("visibilitychange", handleVisibilityChange);
}, [roundCode, isJoiner]); // eslint-disable-line react-hooks/exhaustive-deps
// Same reasoning as above: wants applyRoundSnapshot added, but it's a
// plain function recreated every render. Backlogged with the other two.
useEffect(() => {
  if (!roundCode || !isJoiner) return;
  const interval = setInterval(() => {
    const fetchedFor = roundCode;
    fetchRound(roundCode)
      .then(result => {
        if (roundCodeRef.current !== fetchedFor) return; // stale — round changed while in flight
        if (result?.data) {
          if (!lastSyncedAt.current || result.updated_at > lastSyncedAt.current) {
            lastSyncedAt.current = result.updated_at;
            applyRoundSnapshot(result.data, undefined, true);
          }
        }
      })
      .catch(() => {});
  }, 30000);
  return () => clearInterval(interval);
}, [roundCode, isJoiner]); // eslint-disable-line react-hooks/exhaustive-deps
// Same reasoning as the two above: wants applyRoundSnapshot added, but
// it's a plain function recreated every render, not memoized. All three
// applyRoundSnapshot/gateOrApplySnapshot warnings backlogged together as
// one dedicated refactor (see StoppedCounting_Decisions_and_Rules.md).

// Helpers to get the current team selection for a game, ensuring it always has the correct shape

// Single source of truth for clearing round-identity state before a
// genuinely new round begins (Aug 2026). Previously reimplemented
// separately by 4 different entry points - 2 of them (resetSetup, and
// startRound's own "format changed" branch) already did this correctly,
// 2 of them (handleLoadTemplate, loadSetup) only cleared React state and
// silently forgot the matching localStorage snapshot, and one path
// (startRound's "already complete, same format" shortcut) cleared
// NOTHING at all - confirmed as the direct cause of round 8466 inheriting
// round 1902's untouched scores, since nothing distinguished "review the
// round I just finished" from "start a genuinely new one with the same
// format." Consolidating into one function doesn't change behavior for
// the two paths that were already correct - it upgrades the ones that
// weren't to match, using the exact logic already proven correct tonight
// rather than inventing anything new.
function clearRoundIdentityState({ clearTeamAssignments = true } = {}) {
  setScores({});
  setWolfHoles({});
  setLastHoleSaved(null);
  setCurrentHole(1);
  setCompletedAt(null);
  setPendingNextGameIndex(null);
  setRoundCode(null);
  if (clearTeamAssignments) {
    setTeamGames((prev) => prev.map((g) => ({ ...g, teams: {} })));
  }
  localStorage.removeItem(AUTO_ROUND_KEY);
  localStorage.removeItem(ROUND_CODE_KEY);
}

async function startRound() {
  // A round cannot start without a complete course (all 18 pars and handicaps).
  // Without this, blank pars reach scoring and every score is misread.
  const setupProblem = getSetupProblem(course, allPlayers, mode);
  if (setupProblem) {
    setSetupMessage(setupProblem);
    alert(setupProblem);
    return;
  }

  // Start Round never silently resumes an unfinished round. A round this
  // phone was attached to (Join / Admin Join) is always cleared locally, and
  // any other unfinished round asks first. Clearing only affects this phone;
  // the saved round stays in the cloud.
  // No popups here. A host's in-progress round is never cleared by Start Round:
  // Start Round is not shown during a round (Continue/Finish are), so reaching
  // it means "keep going." Joined phones still clear on start, as approved.
  // Once this run clears the round, the state values captured in this function
  // are stale (React state updates land after this function returns). So every
  // later step reads startingFresh/freshCode instead of lastHoleSaved/roundCode.
  let startingFresh = false;
  let freshCode = null;
  const unfinished = completedAt == null && Object.keys(scores).length > 0;
  if (unfinished && roundCode) {
    const attached = localStorage.getItem(ATTACHED_ROUND_KEY) === roundCode;
    if (!attached) {
      goToLive();
      return;
    }
    clearRoundIdentityState();
    startingFresh = true;
    localStorage.removeItem(ATTACHED_ROUND_KEY);
  }

  // A finished round is never resumed or reviewed by Start Round. Start Round
  // always begins a NEW round with a NEW code. The finished round stays saved
  // in the cloud and in Results. Clearing is done before a fresh code is set,
  // so nothing can write into the finished round's code.
  if (completedAt != null) {
    clearRoundIdentityState();
    freshCode = await generateUniqueRoundCode();
    setRoundCode(freshCode);
    startingFresh = true;
  }

  // CONFIRMED REAL BUG (Aug 2026): startRound() never touched isJoiner at
  // all — only one specific, separate button ever cleared it. If a
  // device had isJoiner=true left over from previously joining a
  // DIFFERENT round to view it, the completely normal Setup → Start
  // Round flow would never clear that stale flag. The app would then
  // treat a brand new round you're hosting as something you're only
  // viewing, and could pull in an unrelated old round's data instead of
  // your own fresh setup (explains a format silently reverting to
  // something you never selected). Starting a round should always mean
  // you're the host, regardless of whatever stale state exists.
  setIsJoiner(false);
  localStorage.removeItem("golf-betting-is-joiner-v1");
  setIsFinalRecord(false);
  setFinalRecordOriginalCode(null);
  localStorage.removeItem("golf-betting-is-final-record-v1");
  localStorage.removeItem("golf-betting-final-record-original-v1");

if (enableTeamGame && teamGameFormat === "press" && teamGames.length > 0 && totalHoles > 18) {
    setSetupMessage(`Team game holes cannot exceed 18. Currently ${totalHoles}.`);
    alert(`Team game holes cannot exceed 18. Currently ${totalHoles}.`);
    return;
  }
if (enableTeamGame && teamGameFormat === "press" && teamGames.length > 0 && totalHoles === 0) {
    setSetupMessage("Please set holes for at least one team game.");
    alert("Please set holes for at least one team game.");
    return;
  }

  // Warn if scores already exist but no round code — would create a duplicate
  const hasScores = Object.keys(scores).length > 0;
  if (hasScores && !roundCode) {
    const confirmed = window.confirm("You have scores entered but no active round code. Starting now will create a new round — previous scores may be lost. Continue?");
    if (!confirmed) return;
  }

  // Round already complete: go back to Live so user can view/edit scorecard —
  // but ONLY if the round's actual format hasn't changed since it was last
  // saved. CRITICAL_GUARDS.md Guard #42: this check used to fire purely on
  // lastHoleSaved >= 18, with no awareness that the person may have just
  // changed teamGameFormat/enableTeamGame in Setup (e.g. Press -> Wolf)
  // before hitting Start again. That silently routed them to Live with the
  // OLD round's scores/wolfHoles still sitting in state, rendering under
  // the NEW format as if already played — confirmed directly: a finished
  // Press round's scores made Wolf look fully pre-filled in, wolf
  // selections included. Confirmed this is a real risk, not just a
  // testing artifact: the ordinary way a new round gets configured is by
  // opening Setup and editing straight from wherever the app last left
  // off, not by an explicit reset step every time.
  if (completedAt == null && lastHoleSaved != null && lastHoleSaved >= 18) {
    const savedSnapshot = safeReadJsonStorage(AUTO_ROUND_KEY, null);

    if (isSameRoundFormat(savedSnapshot, teamGameFormat, enableTeamGame)) {
      // CONFIRMED REAL BUG, FIXED (Aug 2026): this used to silently assume
      // "same format after a completed round" always meant "let me go
      // back and review/fix a score" - jumping straight to Live with
      // nothing cleared. It had no way to tell that apart from "I'm
      // starting a genuinely new round that happens to use the same
      // format as last time" - which is the ordinary, common case for
      // this group, not a rare one. That gap is what let round 8466
      // silently inherit round 1902's untouched scores. Now asks
      // explicitly instead of guessing.
      const wantsToReview = window.confirm(
        "The last round is already complete. Tap OK to go back and review/edit it, or Cancel to start a brand new round."
      );
      if (wantsToReview) {
        setPendingNextGameIndex(null);
        setScreen("live");
        return;
      }
      clearRoundIdentityState();
      startingFresh = true;
      // falls through to the normal round-start logic below, same as the
      // format-changed branch already did
    } else {

    // Format changed since the round completed — this is a new round, not
    // a revisit of the old one. The finished round's real data is already
    // safely saved (Supabase + saved-rounds history); clear the local
    // in-progress fields so they can't leak into what's being started now.
    clearRoundIdentityState();
    startingFresh = true;
    // fall through to the normal round-start logic below
    }
  }

  const requiredHole = !startingFresh && lastHoleSaved != null ? nextHoleAfter(lastHoleSaved) : 1;

  const requiredGameIndex = teamGames.findIndex((game, index) => {
    const range = getTeamGameRange(teamGames, index);
    return requiredHole >= range.start && requiredHole <= range.end;
  });

  const hasValidTeamGameForRequiredHole =
    requiredGameIndex >= 0 &&
    (() => {
      const selection = getTeamGameSelection(requiredGameIndex);
      if (!selection) return false;

      if (mode === "5p") {
        return (
          (selection.team1 || []).filter(Boolean).length === 2 &&
          (selection.team2 || []).filter(Boolean).length === 2 &&
          (selection.team3 || []).filter(Boolean).length === 2 &&
          (selection.team4 || []).filter(Boolean).length === 2
        );
      }

      if (mode === "4p") {
        return (
          (selection.team1 || []).filter(Boolean).length === 2 &&
          (selection.team2 || []).filter(Boolean).length === 2
        );
      }

      if (mode === "3p") {
        return (
          (selection.team1 || []).filter(Boolean).length === 2 &&
          (selection.team2 || []).filter(Boolean).length === 1
        );
      }

      return false;
    })();

 if (enableTeamGame && teamGameFormat !== "wolf" && !hasValidTeamGameForRequiredHole) {
  // If a template is loaded and teams just aren't set yet, scroll to team assignment
  // rather than throwing an error — teams are picked on the day
  if (loadedTemplate) {
    setSetupMessage("Pick your teams for today, then start.");
    if (requiredGameIndex >= 0) {
      setFocusGameTarget({ gameIndex: requiredGameIndex, nonce: Date.now() });
      setTimeout(() => {
        setFocusGameTarget({ gameIndex: requiredGameIndex, nonce: Date.now() });
      }, 0);
    }
    // Expand the edit form so user can see Team Assignments
    setLoadedTemplate(null);
    return;
  }

  const gameLabel = requiredGameIndex >= 0 ? `Game ${requiredGameIndex + 1}` : "a game";
  setSetupMessage(`Set teams for ${gameLabel} before continuing.`);
  if (requiredGameIndex >= 0) {
    setFocusGameTarget({ gameIndex: requiredGameIndex, nonce: Date.now() });
  }
  alert(`Set teams for ${gameLabel} before continuing.`);
  if (requiredGameIndex >= 0) {
    setTimeout(() => {
      setFocusGameTarget({ gameIndex: requiredGameIndex, nonce: Date.now() });
    }, 0);
  }
  return;
}

if (!enableTeamGame && !skinsEnabled) {
  if (matches.length === 0) {
    setSetupMessage("Add at least one 1v1 match, team game, or enable Skins before starting.");
    alert("Add at least one 1v1 match, team game, or enable Skins before starting.");
    return;
  }

  const invalidMatch = matches.find((match) => {
    if (match.gameType === "ninePoint") {
      const ids = getNinePointPlayerIds(match);
      const expectedCount = ids.length; // however many are set, all must be unique and non-empty
      return !NINE_POINT_SCALES[expectedCount] || new Set(ids).size !== expectedCount;
    }

    return !match.p1Id || !match.p2Id || match.p1Id === match.p2Id;
  });

  if (invalidMatch) {
    setSetupMessage("Finish selecting players for each match before starting.");
    alert("Finish selecting players for each match before starting.");
    return;
  }
}

  if (!startingFresh && lastHoleSaved != null) {
    setCurrentHole(nextHoleAfter(lastHoleSaved));
  } else {
    setCurrentHole(1);
  }

  // Require a course to be selected (skip if course already chosen)
  if (!course?.name || !course?.pars?.length) {
    alert("Please select a course before starting the round.");
    return;
  }

  // Warn about unnamed players (active slots only, not unused P4/P5)
  const unnamedCount = getActivePlayers(allPlayers, mode).filter(p => !p.name || p.name.match(/^P\d+$/)).length;
  if (unnamedCount > 0) {
    const confirmed = window.confirm(`${unnamedCount} player${unnamedCount > 1 ? "s have" : " has"} no name (showing as P1, P2 etc). Continue anyway?`);
    if (!confirmed) return;
  }

  setPendingNextGameIndex(null);

  // If continuing existing round (scores exist), skip preview and go straight to live
  if (!startingFresh && lastHoleSaved != null && lastHoleSaved > 0) {
    setScreen("live");
  } else {
    setScreen("preview");
  }

  // Generate a round code if we don't have one, then push initial state
  const code = freshCode || roundCode || (await generateUniqueRoundCode());
  if (!roundCode || freshCode) setRoundCode(code);
  // Only notify on truly new rounds (no scores entered yet)
  if (Object.keys(scores).length === 0) notifyRound("started", code);

  // Auto-generate round name if blank
  const today = new Date();
  const monthDay = today.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const autoName = course?.name ? `${monthDay} - ${course.name}` : monthDay;
  const nameToUse = roundName.trim() || autoName;
  if (!roundName.trim()) setRoundName(nameToUse);

  // Push to Supabase (fire-and-forget; errors shown via syncMessage)
  const snapshot = {
    savedAt: new Date().toISOString(),
    roundName: nameToUse,
    mode,
    allPlayers,
    course,
    scores,
    handicapMode,
    enableTeamGame,
    noPar3TeamGame,
    teamGameUnitAmount,
    pressTrigger,
    birdiesEnabled,
    birdieBetAmount,
    toyRule,
    teamGames,
    matches,
    screen: "live",
    currentHole: lastHoleSaved != null ? nextHoleAfter(lastHoleSaved) : 1,
    lastHoleSaved,
  };

  setIsSyncing(true);
  setSyncMessage("Saving...");
  shareRoundWithDevice(code, snapshot, deviceId)
    .then((result) => setSyncMessage(result.blocked ? "⚠️ Not saved — this device may be behind" : `Code: ${code}`))
    .catch(() => setSyncMessage("Save failed — check connection"))
    .finally(() => setIsSyncing(false));

  setTimeout(() => {
    const scrollTarget = teamGameFormat === "wolf" ? wolfCardRef.current : scoreEntryRef.current;
    scrollTarget?.scrollIntoView({
      behavior: "smooth",
      block: "start",
    });
  }, 0);
}

function backToSetup() {
  setScreen("setup");
}

// CRITICAL_GUARDS.md Guard #41: resolves the stale-round interstitial.
// "acknowledge" applies the gated snapshot exactly as a normal restore
// would have (same follow-up as the ungated path — roundCode,
// justRestoredRef, restoreTimeRef) and proceeds to whatever screen the
// snapshot itself specifies (almost always Results for a completed
// round). "startFresh" discards the gated snapshot entirely and sends the
// person to a clean Setup screen instead, without ever loading the old
// round into state.
function resolveStaleRoundGate(action) {
  const gate = staleRoundGate;
  if (!gate) return;
  setStaleRoundGate(null);
  if (action === "acknowledge") {
    applyRoundSnapshot(gate.snapshot, gate.successMessage);
    if (gate.code) setRoundCode(gate.code);
    justRestoredRef.current = true;
    restoreTimeRef.current = Date.now();
  } else {
    setScreen("setup");
  }
}

async function shareCurrentRound() {
  try {
    setIsSyncing(true);
    setSyncMessage("Sharing...");
    const code = roundCode || (await generateUniqueRoundCode());
    if (!roundCode) setRoundCode(code);
    const snapshot = buildCurrentRoundSnapshot();
    const result = await shareRoundWithDevice(code, snapshot, deviceId);
    setSyncMessage(result.blocked ? "⚠️ Not saved — this device may be behind" : `Code: ${code}`);
  } catch (err) {
    setSyncMessage("Share failed — check connection");
    console.error("Share error:", err);
  } finally {
    setIsSyncing(false);
  }
}

function hasValidTeamSetup() {
  if (!enableTeamGame) return true;
  // Wolf has no fixed teams to pre-select — Wolf/partner is picked live,
  // hole by hole, in WolfHoleCard. Nothing here to validate against.
  if (teamGameFormat === "wolf") return true;
  if (teamGames.length === 0) return true;

  // Only validate the first game — future games get selected as you go
  const requiredHole = lastHoleSaved != null ? nextHoleAfter(lastHoleSaved) : 1;
  const requiredGameIndex = teamGames.findIndex((game, index) => {
    const range = getTeamGameRange(teamGames, index);
    return requiredHole >= range.start && requiredHole <= range.end;
  });

  const gameIndex = requiredGameIndex >= 0 ? requiredGameIndex : 0;
  const selection = getTeamGameSelection(gameIndex);
  if (!selection) return false;

  if (mode === "5p") {
    return (selection.team1 || []).filter(Boolean).length === 2 &&
           (selection.team2 || []).filter(Boolean).length === 2 &&
           (selection.team3 || []).filter(Boolean).length === 2 &&
           (selection.team4 || []).filter(Boolean).length === 2;
  } else if (mode === "4p") {
    return (selection.team1 || []).filter(Boolean).length === 2 &&
           (selection.team2 || []).filter(Boolean).length === 2;
  }
  return (selection.team1 || []).filter(Boolean).length === 2 &&
         (selection.team2 || []).filter(Boolean).length === 1;
}

function goToResults() {
  if (!hasValidTeamSetup()) {
    alert("Team Game is enabled but teams are not fully selected. Please select teams before proceeding.");
    return;
  }
  setScreen("results");
}

function goToLive(targetHole = null) {
  if (!hasValidTeamSetup()) {
    alert("Team Game is enabled but teams are not fully selected. Please select teams before proceeding.");
    return;
  }
  // targetHole lets a direct "edit this hole" link (Results Level 2) jump
  // straight to a specific hole instead of just returning to wherever
  // currentHole happens to be. Guarded with typeof here on purpose — this
  // function is also wired directly to onClick in one place, which would
  // otherwise silently pass the click event itself as this argument.
  if (typeof targetHole === "number" && targetHole >= 1 && targetHole <= 18) {
    setCurrentHole(targetHole);
  } else if (currentHole > 18) {
    // currentHole gets set to 19 (one past the last real hole) purely as an
    // internal signal to trigger the Round Complete modal — it was never
    // meant to also represent a real, navigable hole. Nothing in the score
    // grid or any game format's per-hole UI has a case for hole 19, so
    // returning to Scoring after a round was completed landed on a blank,
    // meaningless screen for every format, not just Wolf. Reset to the last
    // real hole so there's always something valid and editable to land on.
    setCurrentHole(18);
  }
  setScreen("live");
}

function buildRealHoleResultLines(holeNumber) {
  const holeLines = [];
  const matchLines = [];
  const birdieLines = [];

if (teamGameFormat === "wolf") {
  if (holeNumber < 1 || holeNumber > 18) {
    return { holeLines: ["Not a valid Wolf hole."], matchLines: [], birdieLines: [] };
  }
  const { lines } = getWolfHoleNarrative({
    hole: holeNumber,
    activePlayers,
    wolfHoles,
    getFormat: getWolfFormat,
    course,
    scores,
    handicapMode,
    noPar3Strokes: noPar3TeamGame,
    betAmount: teamGameUnitAmount,
    wolfStyle: teamMatchConfig.wolfStyle || "harrison",
    settlementStyle: teamMatchConfig.wolfSettlementStyle || "pooled",
    birdieEnabled: !!teamMatchConfig.wolfBirdieMultiplierEnabled,
    addAHammerEnabled: !!teamMatchConfig.wolfAddAHammer,
    addAHammerHammerHolesOnly: !!teamMatchConfig.wolfAddAHammerHammerHolesOnly,
    shuckDoubles: teamMatchConfig.wolfShuckDoubles !== false,
    hammerEnabled: !!teamMatchConfig.wolfHammerEnabled,
    carryoverMode: teamMatchConfig.wolfCarryoverMode || "off",
    maxCarryover: teamMatchConfig.wolfLimitCarryover ? (Number(teamMatchConfig.wolfMaxCarryover) || 2) : null,
  });
  return {
    holeLines: lines.length ? lines : ["Hole not fully scored yet."],
    matchLines: [],
    birdieLines: [],
  };
}

if (!enableTeamGame) {
  const holeScores = scores[holeNumber] || {};
  const playerName = (id) => players.find((p) => p.id === id)?.name || id;

  matches.forEach((match) => {
    if (match.gameType === "ninePoint") return;

        const matchEntry = matchResults.find((entry) => entry.match?.id === match.id);
    const holeResult = matchEntry?.result?.holes?.[holeNumber - 1];

    if (holeResult == null) return;

    const p1Name = playerName(match.p1Id);
    const p2Name = playerName(match.p2Id);

    if (holeResult > 0) {
      holeLines.push(`${p1Name} won hole vs ${p2Name}`);
    } else if (holeResult < 0) {
      holeLines.push(`${p2Name} won hole vs ${p1Name}`);
    } else {
      holeLines.push(`${p1Name} and ${p2Name} tied hole`);
    }

    if (match.birdieEnabled && Number(match.birdieBet || 0) > 0) {
      const par = Number(course.pars?.[holeNumber - 1]);
      const p1Score = Number(holeScores[match.p1Id]);
      const p2Score = Number(holeScores[match.p2Id]);

      if (Number.isFinite(par)) {
        if (Number.isFinite(p1Score) && p1Score <= par - 1) {
          birdieLines.push(`${p1Name} birdie +$${Number(match.birdieBet)}`);
        }

        if (Number.isFinite(p2Score) && p2Score <= par - 1) {
          birdieLines.push(`${p2Name} birdie +$${Number(match.birdieBet)}`);
        }
      }
    }
  });

    return {
    holeLines: holeLines.length ? holeLines : ["No completed 1v1 results for this hole."],
    matchLines: [],
    birdieLines,
  };
}

  const activeGameIndex = teamGames.findIndex((game, index) => {
    const range = getTeamGameRange(teamGames, index);
    return holeNumber >= range.start && holeNumber <= range.end;
  });

  if (activeGameIndex < 0) {
    return {
      holeLines: ["No active game found for this hole."],
      matchLines: [],
      birdieLines: [],
    };
  }

  const selection = getTeamGameSelection(activeGameIndex);
  const holeScores = scores[holeNumber] || {};

  const playerName = (id) =>
    players.find((p) => p.id === id)?.name || id;

 const holeHcp = Number(course?.hcp?.[holeNumber - 1]);

const lowestPlayerHcp = Math.min(
  ...players.map((player) => Number(player.hcp || 0))
);

const strokesOnHole = (playerId) => {
  const player = players.find((p) => p.id === playerId);
  if (!player || !Number.isFinite(holeHcp)) return 0;

  const relativeHcp = Math.max(0, Number(player.hcp || 0) - lowestPlayerHcp);
  const fullRounds = Math.floor(relativeHcp / 18);
  const remainder = relativeHcp % 18;

  return fullRounds + (holeHcp <= remainder ? 1 : 0);
};

const teamBestScore = (ids = [], scoreMap = {}) => {
  const vals = ids
    .map((id) => {
      const gross = Number(scoreMap[id]);
      if (!Number.isFinite(gross)) return null;
      return gross - strokesOnHole(id);
    })
    .filter((v) => Number.isFinite(v));

  return vals.length ? Math.min(...vals) : null;
};


  const matchups =
    mode === "5p"
      ? [
          ["team1", "team2"],
          ["team1", "team3"],
          ["team1", "team4"],
        ]
      : [["team1", "team2"]];

// --- HOLE RESULT (Team 1 perspective, per matchup) ---
// Simple, always-true win/lose/push per matchup — format-independent,
// since "who had the better best-ball score on this hole" is true
// regardless of whether the actual game is Press, Match Play, Net
// Holes, Long/Short, or Stroke. Deliberately NOT the detailed running
// status those formats each compute differently — that already lives
// correctly in "Round Match Status" below, and duplicating it here with
// wrong logic was the actual bug.
//
// Also shows each player's own gross score with their own stroke dots
// — a real, direct sanity check that both the stroke/dot logic and
// whoever entered the scores got it right, visible immediately after
// saving the hole rather than only in Results.

// "Harrison Biro" -> "HB". First-name-only players ("Harrison") show
// their full name instead of an abbreviation like "HA" — only actually
// helpful once there's a last name to abbreviate from.
const initials = (name) => {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0];
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
};

// Builds "HB 5• / RF 6" — each player's own gross score with their own
// stroke dots, exactly the same "gross + dots" convention used
// everywhere else in this app (1v1 and team scorecards on Results) — not
// a new notation invented just for this card. Uses
// formatScoreWithStrokeDots directly, the same shared, tested function
// those other views already rely on, so this can't drift from them.
const teamScoreLine = (team) => {
  const ids = team.filter(Boolean);
  return ids
    .map(id => `${initials(playerName(id))} ${formatScoreWithStrokeDots(id, holeNumber, players, course, scores, handicapMode, teamContext.getHandicapStrokesFn, noPar3TeamGame)}`)
    .join(" / ");
};

matchups.forEach(([a, b]) => {
  const A = selection?.[a] || [];
  const B = selection?.[b] || [];
  if (A.filter(Boolean).length === 0 || B.filter(Boolean).length === 0) return;

  const scoreA = teamBestScore(A, holeScores);
  const scoreB = teamBestScore(B, holeScores);
  if (scoreA == null || scoreB == null) return;

  const teamALine = teamScoreLine(A);
  const teamBLine = teamScoreLine(B);
  if (scoreA < scoreB) holeLines.push(`${teamALine} won vs ${teamBLine}`);
  else if (scoreB < scoreA) holeLines.push(`${teamALine} lost vs ${teamBLine}`);
  else holeLines.push(`${teamALine} pushed vs ${teamBLine}`);
});

// --- BIRDIES ---
const par = Number(course.pars?.[holeNumber - 1]);
const bet = Number(birdieBetAmount || 0);
const enabled = !!birdiesEnabled && bet > 0;

if (enabled && Number.isFinite(par)) {
  const birdieNames = [];

  players.forEach((player) => {
    const score = Number(holeScores[player.id]);

    if (Number.isFinite(score) && score <= par - 1) {
      birdieNames.push(player.name);
    }
  });

  if (birdieNames.length > 0) {
    birdieLines.push(birdieNames.join(", "));
  }
}

  return { holeLines, matchLines, birdieLines };
}

 // ===== FINAL APP RETURN (DO NOT TOUCH INNER RETURNS ABOVE) =====
return (
  <div className="app-shell">
    {isFinalRecord && (
      <div style={{
        background: "#f0fdf4", border: "1px solid #1b7a3d", borderRadius: 8,
        padding: "10px 14px", marginBottom: 12, display: "flex",
        alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8,
      }}>
        <div style={{ fontSize: 13, color: "#1b7a3d" }}>
          <strong>📌 Viewing final record {roundCode}</strong> — edits here are never auto-saved.
        </div>
        <button
          onClick={async () => {
            if (!window.confirm(`Save these edits as a new version of round ${finalRecordOriginalCode}? ${roundCode} itself will not be changed.`)) return;
            try {
              const newId = await saveRoundRevision(finalRecordOriginalCode, buildCurrentRoundSnapshot(), deviceId);
              alert(`Saved as new version: ${newId}`);
              setRoundCode(newId);
              localStorage.setItem(ROUND_CODE_KEY, newId);
            } catch {
              alert("Could not save a new version — check your connection and try again.");
            }
          }}
          style={{
            padding: "6px 14px", fontSize: 13, fontWeight: 700, background: "#1b7a3d",
            color: "#fff", border: "none", borderRadius: 6, cursor: "pointer", fontFamily: "inherit",
          }}
        >
          Save Edits to New Version
        </button>
      </div>
    )}
    <div
  style={{
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: 12,
  }}
>
  <h2 style={{ margin: 0, whiteSpace: "nowrap" }}>
  <span style={{ color: "#1a5c35", fontFamily: "'Georgia', serif" }}>Stopped</span>
  <span style={{ color: "#b8952a", fontFamily: "'Georgia', serif" }}>Counting</span>
</h2>

<div style={{ display: "flex", gap: 4, alignItems: "center", flexWrap: "wrap", justifyContent: "flex-end" }}>    
<button
      className="secondary-button"
      onClick={() => { if (isJoiner) { setScreen("setup"); } else { backToSetup(); } }}
      disabled={screen === "setup"}
      title={isJoiner ? "You joined this round — Setup is view only" : ""}
      style={isJoiner ? { opacity: 0.5, cursor: "default" } : {}}
    >
      {isJoiner ? "👁 Setup" : "Setup"}
    </button>

    <button
      className="secondary-button"
      onClick={() => goToLive()}
      disabled={screen === "live"}
    >
      Scoring
    </button>

    <button
      className="secondary-button"
      onClick={goToResults}
      disabled={screen === "results"}
    >
      Results
    </button>

    <button
      className="secondary-button"
      onClick={() => setScreen("join")}
      disabled={screen === "join"}
    >
      Join
    </button>

    <button
      className="secondary-button"
      onClick={() => setScreen("history")}
      disabled={screen === "history"}
    >
      History
    </button>

    <button
      className="secondary-button"
      onClick={() => setScreen("admin")}
      disabled={screen === "admin"}
    >
      🔧
    </button>

    <button
      className="secondary-button"
      onClick={() => setScreen("trip")}
      disabled={screen === "trip"}
    >
      Multi-Group
    </button>

    <button
      className="secondary-button"
      onClick={shareCurrentRound}
      disabled={isSyncing}
    >
      {isSyncing ? "Syncing…" : roundCode ? `🟢 ${roundCode}` : "Share"}
    </button>

    {syncMessage && !roundCode && (
      <span style={{ fontSize: 12, color: "#b3261e", whiteSpace: "nowrap" }}>
        {syncMessage}
      </span>
    )}

    <button
      onClick={() => setShowBugReport(true)}
      title="Report a bug"
      style={{
        background: "transparent",
        border: "1px solid #d1d5db",
        borderRadius: 6,
        padding: "4px 8px",
        fontSize: 16,
        cursor: "pointer",
        lineHeight: 1,
      }}
    >
      🐛
    </button>
  </div>
</div>

    {screen === "stale-gate" && staleRoundGate && (
      <div style={{ padding: "40px 20px", maxWidth: 480, margin: "0 auto", textAlign: "center" }}>
        <div style={{ fontSize: 40, marginBottom: 12 }}>⏱️</div>
        <h2 style={{ marginBottom: 12 }}>This Round Already Finished</h2>
        <p style={{ color: "#555", marginBottom: 8 }}>
          {(() => {
            const hrs = staleRoundGate.hoursSince;
            const days = Math.floor(hrs / 24);
            const when = days >= 1
              ? `${days} day${days === 1 ? "" : "s"} ago`
              : `${Math.floor(hrs)} hours ago`;
            return `This round was completed ${when}. Reopening it now will land you back on that finished round.`;
          })()}
        </p>
        <p style={{ color: "#777", fontSize: 13, marginBottom: 24 }}>
          If you meant to check the final scorecard or fix a score, continue below.
          If you meant to start a new round, start fresh instead — your finished
          round's data is safe either way.
        </p>
        <div style={{ display: "flex", gap: 12, justifyContent: "center", flexWrap: "wrap" }}>
          <button
            onClick={() => resolveStaleRoundGate("acknowledge")}
            style={{
              background: "#1b7a3d",
              color: "#fff",
              border: "none",
              borderRadius: 8,
              padding: "10px 20px",
              fontSize: 15,
              cursor: "pointer",
            }}
          >
            Continue to This Round
          </button>
          <button
            className="secondary-button"
            onClick={() => resolveStaleRoundGate("startFresh")}
          >
            Start Fresh Instead
          </button>
        </div>
      </div>
    )}

    {screen === "preview" && (() => {
      // Determine where to go back: if round is in progress go to live, else setup
      const returnTo = lastHoleSaved != null || Object.keys(scores).length > 0 ? "live" : "setup";
      return (
      <div style={{ padding: "0 4px" }}>
        <RoundPreview
          players={players}
          course={course}
          matches={matches}
          teamGames={teamGames}
          teamGameFormat={teamGameFormat}
          teamGameUnitAmount={teamGameUnitAmount}
          handicapMode={handicapMode}
          handicapDistribution={handicapDistribution}
          customSegmentStrokes={customSegmentStrokes}
          enableTeamGame={enableTeamGame}
          noPar3TeamGame={noPar3TeamGame}
          birdiesEnabled={birdiesEnabled}
          birdieBetAmount={birdieBetAmount}
          skinsEnabled={skinsEnabled}
          roundCode={roundCode}
          inProgress={returnTo === "live"}
          onBack={() => setScreen(returnTo)}
          onConfirm={() => setScreen("live")}
        />
      </div>
      );
    })()}

    {screen === "setup" && (
      <>
        {isJoiner && (
          <div style={{
            background: "#fef3c7", border: "1px solid #fcd34d",
            borderRadius: 8, padding: "10px 14px", marginBottom: 12,
            fontSize: 13, color: "#92400e", fontWeight: 500,
          }}>
            👁 You joined this round — Setup is view only.{" "}
            <button
              onClick={async () => { setIsJoiner(false); localStorage.removeItem("golf-betting-is-joiner-v1"); setIsFinalRecord(false); setFinalRecordOriginalCode(null); localStorage.removeItem("golf-betting-is-final-record-v1"); localStorage.removeItem("golf-betting-final-record-original-v1"); setRoundCode(await generateUniqueRoundCode()); setRoundName(""); }}
              style={{ background: "transparent", border: "none", color: "#92400e", fontWeight: 700, cursor: "pointer", textDecoration: "underline", fontFamily: "inherit", fontSize: 13, padding: 0 }}
            >
              Start my own round →
            </button>
          </div>
        )}
  <SetupScreen
    mode={mode}
    handleModeChange={handleModeChange}
    handicapMode={handicapMode}
    setHandicapMode={setHandicapMode}
    players={players}
    handlePlayerChange={handlePlayerChange}
    saveSetup={saveSetup}
    loadSetup={loadSetup}
    resetSetup={resetSetup}
    saveLastRound={saveLastRound}
    loadLastRound={loadLastRound}
    savedRoundName={savedRoundName}
    setSavedRoundName={setSavedRoundName}
    saveNamedRound={saveNamedRound}
    savedRounds={savedRounds}
    selectedSavedRoundId={selectedSavedRoundId}
    setSelectedSavedRoundId={setSelectedSavedRoundId}
    loadNamedRound={loadNamedRound}
    deleteNamedRound={deleteNamedRound}
    exportSavedRounds={exportSavedRounds}
    importSavedRounds={importSavedRounds}
    setupMessage={setupMessage}
    course={course}
    updateCourseName={updateCourseName}
    updateCoursePar={updateCoursePar}
    updateCourseHcp={updateCourseHcp}
    teamGameUnitAmount={teamGameUnitAmount}
    setTeamGameUnitAmount={setTeamGameUnitAmount}
    birdiesEnabled={birdiesEnabled}
    setBirdiesEnabled={setBirdiesEnabled}
    birdieBetAmount={birdieBetAmount}
    toyRule={toyRule}
    setToyRule={setToyRule}
    setBirdieBetAmount={setBirdieBetAmount}
    noPar3TeamGame={noPar3TeamGame}
    setNoPar3TeamGame={setNoPar3TeamGame}
    handicapDistribution={handicapDistribution}
    setHandicapDistribution={setHandicapDistribution}
    groupHandicapOverride={groupHandicapOverride}
    setGroupHandicapOverride={setGroupHandicapOverride}
    groupHandicapMode={groupHandicapMode}
    setGroupHandicapMode={setGroupHandicapMode}
    customSegmentStrokes={customSegmentStrokes}
    setCustomSegmentStrokes={setCustomSegmentStrokes}
    pressTrigger={pressTrigger}
    setPressTrigger={setPressTrigger}
    skinsEnabled={skinsEnabled}
    setSkinsEnabled={setSkinsEnabled}
    skinsType={skinsType}
    setSkinsType={setSkinsType}
    skinsGross={skinsGross}
    setSkinsGross={setSkinsGross}
    skinValueAmount={skinValueAmount}
    setSkinValueAmount={setSkinValueAmount}
    skinCarryover={skinCarryover}
    setSkinCarryover={setSkinCarryover}
    skinBirdie={skinBirdie}
    setSkinBirdie={setSkinBirdie}
    skinBirdieDoubleCarryover={skinBirdieDoubleCarryover}
    setSkinBirdieDoubleCarryover={setSkinBirdieDoubleCarryover}
    potType={potType}
    setPotType={setPotType}
    potDonation={potDonation}
    setPotDonation={setPotDonation}
    potBaseUnit={potBaseUnit}
    setPotBaseUnit={setPotBaseUnit}
    saveCourseToLibrary={saveCourseToLibrary}
    checkCourseExists={checkCourseExists}
    updateCourseInLibrary={updateCourseInLibrary}
    deleteCourseFromLibrary={deleteCourseFromLibrary}
    incrementCourseUse={incrementCourseUse}
    deviceId={deviceId}
    searchCourses={searchCourses}
    applyPreset={applyPreset}
    setTeamGames={setTeamGames}
    teamGames={teamGames}
    totalHoles={totalHoles}
    getTeamGameRange={getTeamGameRange}
    hasDuplicateSelections={hasDuplicateSelections}
    getTeamGameSelection={getTeamGameSelection}
    renderTeamSelectors={renderTeamSelectors}
    expandedGame={expandedGame}
    setExpandedGame={setExpandedGame}
    addMatch={addMatch}
    addNinePointMatch={addNinePointMatch}
    addTwelvePointMatch={addTwelvePointMatch}
    addTwentyPointMatch={addTwentyPointMatch}
    autoCreateMatches={autoCreateMatches}
    matches={matches}
    matchResults={matchResults}
    birdieResults={birdieResults}
    updateMatch={updateMatch}
    removeMatch={removeMatch}
    startRound={startRound}
    createDefaultTeamGame={createDefaultTeamGame}
    focusGameTarget={focusGameTarget}
    roundInProgress={roundInProgress}
    onContinueRound={() => goToLive()}
    onFinishRound={finishRound}
    enableTeamGame={enableTeamGame}
    setEnableTeamGame={setEnableTeamGame}
    teamGameFormat={teamGameFormat}
    setTeamGameFormat={setTeamGameFormat}
    teamMatchConfig={teamMatchConfig}
    setTeamMatchConfig={setTeamMatchConfig}
    goToLive={goToLive}
    goToResults={goToResults}
    roundName={roundName}
    setRoundName={(v) => setRoundName(prev => {
      const next = typeof v === "function" ? v(prev) : v;
      return typeof next === "string" ? next.replace(/(?:^|\s)\S/g, c => c.toUpperCase()) : next;
    })}
    courseName={course?.name || ""}
    myTemplates={myTemplates}
    templateStatus={templateStatus}
    onSaveTemplate={handleSaveTemplate}
    onLoadTemplate={handleLoadTemplate}
    loadedTemplate={loadedTemplate}
    setLoadedTemplate={setLoadedTemplate}
    onDeleteTemplate={handleDeleteTemplate}
    onToggleTemplateVisibility={handleToggleTemplateVisibility}
    onUpdateTemplate={handleUpdateTemplate}
    onSearchTemplates={searchTemplates}
    onLoadMyTemplates={loadMyTemplates}
   />
      </>
    )}

    {screen === "live" && (
      <>
      {joinedViewOnly && (
        <div style={{
          background: "#fef3c7", border: "1px solid #fcd34d",
          borderRadius: 8, padding: "10px 14px", margin: "8px 12px",
          fontSize: 13, color: "#92400e", fontWeight: 500,
        }}>
          👁 Viewing round {roundCode}. Scores won't save from this phone until you turn on editing.{" "}
          <button
            onClick={() => setCanEditJoined(true)}
            style={{ background: "#92400e", color: "#fff", border: "none", borderRadius: 6, padding: "6px 10px", fontWeight: 700, cursor: "pointer", fontFamily: "inherit", fontSize: 13 }}
          >
            Edit scores
          </button>
        </div>
      )}
      {!completedAt && !joinedViewOnly && !isFinalRecord && getPlayedHoles(scores, activePlayers, roundStartHole).length > 0 && (
        <div style={{ margin: "8px 12px" }}>
          <button
            onClick={finishRound}
            style={{ width: "100%", background: "#1f2937", color: "#fff", border: "none", borderRadius: 8, padding: "10px 14px", fontWeight: 700, cursor: "pointer", fontFamily: "inherit", fontSize: 14 }}
          >
            🏁 Finish round
          </button>
        </div>
      )}

      {roundFullyScored && !finishPromptHidden && (
        <div style={{ margin: "8px 12px", padding: 12, background: "#ecfdf5", border: "1px solid #6ee7b7", borderRadius: 8 }}>
          <div style={{ fontWeight: 700, marginBottom: 8, fontSize: 14 }}>All 18 holes are scored. Finish the round?</div>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              onClick={finishRound}
              style={{ flex: 1, background: "#1f2937", color: "#fff", border: "none", borderRadius: 8, padding: "10px 14px", fontWeight: 700, cursor: "pointer", fontFamily: "inherit", fontSize: 14 }}
            >
              🏁 Finish round
            </button>
            <button
              onClick={() => setFinishPromptHidden(true)}
              style={{ flex: 1, background: "#fff", color: "#1f2937", border: "1px solid #9ca3af", borderRadius: 8, padding: "10px 14px", fontWeight: 600, cursor: "pointer", fontFamily: "inherit", fontSize: 14 }}
            >
              Not yet
            </button>
          </div>
        </div>
      )}

      {/* ROUND COMPLETE MODAL */}
      {showRoundCompleteModal && (
        <div style={{
          position: "fixed", inset: 0, background: "rgba(0,0,0,0.6)",
          display: "flex", alignItems: "center", justifyContent: "center",
          zIndex: 1000, padding: 20,
        }}>
          <div style={{
            background: "#fff", borderRadius: 16, padding: 24,
            width: "100%", maxWidth: 360,
            boxShadow: "0 8px 32px rgba(0,0,0,0.3)",
          }}>
            <div style={{ textAlign: "center", marginBottom: 20 }}>
              <div style={{ fontSize: 48 }}>🏁</div>
              <div style={{ fontSize: 22, fontWeight: 800, color: "#1a5c35", marginTop: 8 }}>
                Round Complete!
              </div>
              <div style={{ fontSize: 13, color: "#6b7280", marginTop: 4 }}>
                Save this round to access it later
              </div>
            </div>

            <input
              type="text"
              value={roundSaveName}
              onChange={e => setRoundSaveName(e.target.value)}
              placeholder="Round name"
              style={{
                width: "100%", fontSize: 15, fontWeight: 600,
                padding: "10px 12px", border: "1px solid #c3ddd0",
                borderRadius: 8, background: "#f0f7f3",
                color: "#1a1a1a", fontFamily: "inherit",
                boxSizing: "border-box", marginBottom: 12,
              }}
            />

            {/* Save to Stats checkbox */}
            <label style={{
              display: "flex", alignItems: "center", gap: 10,
              padding: "10px 12px", marginBottom: 16,
              background: saveToStats ? "#f0f7f3" : "#fafafa",
              border: `1px solid ${saveToStats ? "#c3ddd0" : "#d1d5db"}`,
              borderRadius: 8, cursor: "pointer",
            }}>
              <input
                type="checkbox"
                checked={saveToStats}
                onChange={e => setSaveToStats(e.target.checked)}
                style={{ width: 18, height: 18, accentColor: "#1a5c35", cursor: "pointer" }}
              />
              <div>
                <div style={{ fontSize: 14, fontWeight: 600, color: "#1a1a1a" }}>
                  Save to History & Stats
                </div>
                <div style={{ fontSize: 11, color: "#6b7280", marginTop: 1 }}>
                  Adds to cumulative leaderboard across all rounds
                </div>
              </div>
            </label>

            <div style={{ fontSize: 12, color: "#6b7280", marginBottom: 16, textAlign: "center" }}>
              You can edit any hole score or game setup after saving
            </div>

            <button
              onClick={() => {
                const saved = saveRoundFromResults(roundSaveName);
                setShowRoundCompleteModal(false);
                setScreen("results");
                setSaveMessage(saved ? "Round saved ✓" : null);
              }}
              style={{
                width: "100%", padding: 14, fontSize: 16, fontWeight: 700,
                background: "#1a5c35", color: "#fff", border: "none",
                borderRadius: 10, cursor: "pointer", fontFamily: "inherit",
                marginBottom: 10,
              }}
            >
              Save Round & See Results
            </button>

            <button
              onClick={() => {
                setShowRoundCompleteModal(false);
                setCurrentHole(lastHoleSaved ?? 1);
              }}
              style={{
                width: "100%", padding: 12, fontSize: 14, fontWeight: 600,
                background: "transparent", color: "#6b7280",
                border: "1px solid #d1d5db", borderRadius: 10,
                cursor: "pointer", fontFamily: "inherit",
              }}
            >
              Keep scoring
            </button>
          </div>
        </div>
      )}
{pendingNextGameIndex == null && (
  <>
    {saveMessage && (
      <div
        style={{
          background: "#e6f4ea",
          border: "1px solid #b7e1cd",
          padding: 10,
          marginBottom: 8,
          borderRadius: 6,
          fontSize: 14,
          fontWeight: 500,
        }}
      >
        <div>
  <div>{saveMessage} ✓</div>
  <div style={{ fontSize: 12, fontWeight: 400, marginTop: 2 }}>
    Results updated below
  </div>
</div>
      </div>
    )}

    {roundCode && (
      <div style={{
        display: "flex", alignItems: "center", justifyContent: "space-between",
        background: "#e8f5e9", border: "1px solid #b7e1cd",
        borderRadius: 8, padding: "6px 14px", marginBottom: 10, fontSize: 12,
      }}>
        <span style={{ color: "#137333", fontWeight: 600 }}>🟢 Code: {roundCode}</span>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <span style={{ color: "#888" }}>{isSyncing ? "Syncing…" : syncMessage}</span>
          <button
            onClick={async () => {
              if (!roundCode || joinedViewOnly) return;
              setIsSyncing(true);
              try {
                const result = await shareRoundWithDevice(roundCode, buildCurrentRoundSnapshot(), deviceId);
                if (!result.blocked) unsavedRef.current = false;
                setSyncMessage(result.blocked
                  ? "⚠️ Not saved — this device may be behind"
                  : "✓ Synced " + new Date().toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}));
              } catch {
                setSyncMessage("⚠️ Sync failed — retry");
              } finally {
                setIsSyncing(false);
              }
            }}
            disabled={isSyncing}
            style={{
              fontSize: 11, padding: "3px 8px", fontWeight: 600,
              background: isSyncing ? "#ccc" : "#137333", color: "#fff",
              border: "none", borderRadius: 4, cursor: isSyncing ? "not-allowed" : "pointer",
              fontFamily: "inherit",
            }}
          >
            {isSyncing ? "…" : "⟳ Sync"}
          </button>
          <button
            onClick={() => setScreen("preview")}
            style={{
              fontSize: 11, padding: "3px 8px", fontWeight: 600,
              background: "#fff", color: "#137333",
              border: "1px solid #137333", borderRadius: 4, cursor: "pointer",
              fontFamily: "inherit",
            }}
          >
            Dots
          </button>
        </div>
      </div>
    )}

  
  <div ref={wolfCardRef}>
  {teamGameFormat === "wolf" && currentHole >= 1 && currentHole <= 15 && (
    <WolfHoleCard
      currentHole={currentHole}
      players={activePlayers}
      wolfHoles={wolfHoles}
      onUpdateWolfHole={updateWolfHole}
      hammerEnabled={!!teamMatchConfig.wolfHammerEnabled}
      wolfStyle={teamMatchConfig.wolfStyle || "harrison"}
    />
  )}
  {teamGameFormat === "wolf" && currentHole >= 16 && currentHole <= 18 && (() => {
    const superWolfInfo = getWolfHoleNarrative({
      hole: currentHole,
      activePlayers,
      wolfHoles,
      getFormat: getWolfFormat,
      course,
      scores,
      handicapMode,
      noPar3Strokes: noPar3TeamGame,
      betAmount: teamGameUnitAmount,
      wolfStyle: teamMatchConfig.wolfStyle || "harrison",
      settlementStyle: teamMatchConfig.wolfSettlementStyle || "pooled",
      birdieEnabled: !!teamMatchConfig.wolfBirdieMultiplierEnabled,
      addAHammerEnabled: !!teamMatchConfig.wolfAddAHammer,
      addAHammerHammerHolesOnly: !!teamMatchConfig.wolfAddAHammerHammerHolesOnly,
    shuckDoubles: teamMatchConfig.wolfShuckDoubles !== false,
    hammerEnabled: !!teamMatchConfig.wolfHammerEnabled,
    });
    return (
      <WolfHoleCard
        currentHole={currentHole}
        players={activePlayers}
        wolfHoles={wolfHoles}
        onUpdateWolfHole={updateWolfHole}
        hammerEnabled={!!teamMatchConfig.wolfHammerEnabled}
        isSuperWolf
        overrideWolfId={superWolfInfo.wolfId}
        rankedStandings={superWolfInfo.rankedStandings}
        superWolfBetAmount={wolfHoles?.[currentHole]?.superWolfBetAmount ?? null}
        onChangeSuperWolfBetAmount={(hole, amount) => updateWolfHole(hole, { superWolfBetAmount: amount })}
        teamGameUnitAmount={teamGameUnitAmount}
        hittingOrderMode={teamMatchConfig.wolfSuperWolfOrderMode || "standard"}
        settlementStyle={teamMatchConfig.wolfSettlementStyle || "pooled"}
        wolfStyle={teamMatchConfig.wolfStyle || "harrison"}
      />
    );
  })()}
  </div>

  {enableTeamGame && teamGameFormat === "press" && (() => {
    const idx = teamGames.findIndex((_, i) => {
      const r = getTeamGameRange(teamGames, i);
      return currentHole >= r.start && currentHole <= r.end;
    });
    if (idx < 0) return null;
    const labels = ((teamGameResults || []).find((g) => g.index === idx)?.matches || []).map((m) => m.label);
    return (
      <TeamPressHoleCard
        currentHole={currentHole}
        matchupLabels={labels}
        manualPressHoles={teamGames[idx]?.manualPressHoles || {}}
        onToggleCall={(label, hole) => toggleTeamManualPress(idx, label, hole)}
      />
    );
  })()}

  <LiveMatchStatus
    currentHole={currentHole}
    players={activePlayers}
    matches={matches}
    matchResults={matchResults}
    teamGameResults={enableTeamGame ? teamGameResults : []}
    teamGameUnitAmount={teamGameUnitAmount}
    onUpdateMatch={updateMatch}
    onToggleTeamManualPress={toggleTeamManualPress}
  />

  <div ref={scoreEntryRef}>
  <ScoreEntryCard
    currentHole={currentHole}
    course={course}
    players={activePlayers}
    scores={scores}
    setScore={setScore}
    handicapMode={handicapMode}
    getHandicapStrokesFn={teamContext.getHandicapStrokesFn}
    onScoreFocus={() => { isEnteringScore.current = true; }}
    onScoreBlur={() => { isEnteringScore.current = false; }}
    noPar3TeamGame={noPar3TeamGame}
    onPrevHole={() => {
      setCurrentHole(currentHole <= 1 ? 18 : currentHole - 1);
    }}
    onNextHole={() => {
      setCurrentHole(nextHoleAfter(currentHole));
    }}
    onSaveHole={() => {
      if (teamGameFormat === "wolf" && currentHole >= 1 && currentHole <= 18 && !isWolfHoleConfirmed(wolfHoles, currentHole)) {
        alert(`Make a Wolf selection for hole ${currentHole} first — pick a partner, declare Lone/Blind Wolf, or confirm Wolf plays alone.`);
        return;
      }
      // After hole 18, jump to the first blank hole in play order. If nothing is
      // blank, stay on 18 so the "All 18 holes are scored" card can show.
      // currentHole is skipped because its score may not be in this render yet.
      const nextHole =
        currentHole >= 18
          ? (getFirstBlankHole(scores, activePlayers, roundStartHole, currentHole) ?? currentHole)
          : currentHole + 1;

setLastHoleSaved(currentHole);
setSaveMessage(`Hole ${currentHole} saved`);

      // Write directly to localStorage RIGHT HERE, synchronously, with the
      // just-changed values passed in explicitly — don't rely on the
      // separate autosave effect to "notice" this update on its next run.
      // This was a real, confirmed data-loss bug: the effect-based
      // approach was proven (via live testing) to sometimes miss the exact
      // moment of a hole save, even though the live app state was correct
      // the whole time — the Hole Result Card would show right, but the
      // write for that specific hole never landed in localStorage. This
      // makes the critical moment (saving a hole) not depend on effect
      // timing at all.

      if (roundCode) {
        safeMergeWriteJsonStorage(AUTO_ROUND_KEY, {
          lastHoleSaved: currentHole,
          currentHole: nextHole,
          // CRITICAL_GUARDS.md Guard #41: stamp the moment this round
          // actually reaches 18 holes, so a later mount-time restore can
          // tell how long ago it genuinely finished, independent of
          // Supabase's updated_at (which can't be trusted alone — it
          // reflects the last write to the row for any reason).
        }, buildCurrentRoundSnapshot);
      }

      // Force immediate Supabase sync on every hole save — don't wait for
      // debounce. Skipped entirely for a final record (isFinalRecord) —
      // this path shouldn't normally be reachable while viewing one, but
      // gated here too for the same defense-in-depth reasoning as the
      // main autosave effect above.
      if (roundCode && !isFinalRecord && !joinedViewOnly) {
        setTimeout(() => {
          shareRoundWithDevice(roundCode, buildCurrentRoundSnapshot(), deviceId)
            .then(({ code: usedCode, blocked }) => {
              if (!blocked) unsavedRef.current = false;
              // CONFIRMED REAL BUG (Aug 2026): a genuine round-code
              // collision with a different round used to silently
              // block every autosave for the rest of the round, no
              // error, no recovery — confirmed directly against round
              // 8348. shareRoundWithDevice now auto-recovers by moving
              // to a fresh code when this happens; this is where that
              // change actually reaches the visible round code and the
              // player, instead of the round quietly staying invisible
              // to everyone else for the rest of the day.
              if (usedCode && usedCode !== roundCode) {
                setRoundCode(usedCode);
                localStorage.setItem(ROUND_CODE_KEY, usedCode);
                setSyncMessage(`Round code changed to ${usedCode} (${roundCode} was already in use by another round)`);
              } else if (blocked) {
                // CONFIRMED REAL BUG (Sep 2026): this used to be
                // indistinguishable from a real save — see
                // shareRoundWithDevice. Surfaced here since this is the
                // hole-save path, the moment a scorekeeper most needs to
                // know their edit didn't actually persist.
                setSyncMessage("⚠️ This edit wasn't saved — this device may be behind. Refresh before continuing.");
              }
            })
            .catch(() => {
              // A failed save used to be retried once and then dropped with
              // no message, so the phone kept showing scores the database
              // never received. Keep retrying, and say so, until it lands.
              let attempt = 0;
              const retry = () => {
                attempt += 1;
                setSyncMessage(`⚠️ Not saved yet — retrying (${attempt})…`);
                setTimeout(() => {
                  shareRoundWithDevice(roundCode, buildCurrentRoundSnapshot(), deviceId)
                    .then(({ blocked }) => {
                      if (blocked) {
                        setSyncMessage("⚠️ This edit wasn't saved — this device may be behind. Refresh before continuing.");
                        return;
                      }
                      unsavedRef.current = false;
                      setSyncMessage("✓ Saved");
                    })
                    .catch(() => {
                      if (attempt < 10) retry();
                      else setSyncMessage("⚠️ Not saved — check your signal, then tap Sync");
                    });
                }, Math.min(3000 * attempt, 15000));
              };
              retry();
            });
        }, 100);
      }


      const nextGameIndex = teamGames.findIndex((game, index) => {
        const range = getTeamGameRange(teamGames, index);
        return nextHole >= range.start && nextHole <= range.end;
      });

if (enableTeamGame && teamGameFormat !== "wolf" && nextGameIndex >= 0) {
          const selection = getTeamGameSelection(nextGameIndex);

        const hasValidTeams =
          mode === "5p"
            ? (selection.team1 || []).filter(Boolean).length === 2 &&
              (selection.team2 || []).filter(Boolean).length === 2 &&
              (selection.team3 || []).filter(Boolean).length === 2 &&
              (selection.team4 || []).filter(Boolean).length === 2
            : mode === "4p"
            ? (selection.team1 || []).filter(Boolean).length === 2 &&
              (selection.team2 || []).filter(Boolean).length === 2
            : (selection.team1 || []).filter(Boolean).length === 2 &&
              (selection.team2 || []).filter(Boolean).length === 1;

        if (!hasValidTeams) {
          const currentGameIndex = teamGames.findIndex((game, index) => {
            const range = getTeamGameRange(teamGames, index);
            return currentHole >= range.start && currentHole <= range.end;
          });
          if (nextGameIndex !== currentGameIndex) {
            setPendingNextGameIndex(nextGameIndex);
            return;
          }
        }
      }

      setCurrentHole(nextHole);
      setTimeout(() => {
  setSaveMessage(null);
}, 2000);
    }}
    />
</div>
  </>
)}

<HoleResultCard
  lastHoleSaved={lastHoleSaved}
  currentHole={currentHole}
  buildRealHoleResultLines={buildRealHoleResultLines}
  matchResults={matchResults}
  players={players}
  course={course}
  scores={scores}
  handicapMode={handicapMode}
  getHandicapStrokesFn={teamContext.getHandicapStrokesFn}
  noPar3TeamGame={noPar3TeamGame}
  mode={mode}
  enableTeamGame={enableTeamGame}
  teamGameResults={teamGameResults}
  teamGames={teamGames}
  getTeamGameRange={getTeamGameRange}
  getTeamGameSelection={getTeamGameSelection}
  buildHoleResultSubset={buildHoleResultSubset}
  pendingNextGameIndex={pendingNextGameIndex}
  onChooseTeams={pendingNextGameIndex != null ? () => {
    setFocusGameTarget({
      gameIndex: pendingNextGameIndex,
      nonce: Date.now(),
    });
    setScreen("setup");
    setShowProjectedSettlement(false);
  } : null}
/>

{pendingNextGameIndex != null && (() => {
  const completedGameIndex = pendingNextGameIndex - 1;
  const completedGameResult = teamGameResults.find(
    (result) => result.index === completedGameIndex
  );
  const selection = getTeamGameSelection(completedGameIndex);
  const summary = {};

  players.forEach((player) => {
    summary[player.id] = 0;
  });

  (completedGameResult?.matches || []).forEach((matchup) => {
    const parts = matchup.label.split(" ");
    const teamAKey = `team${parts[1] || ""}`.toLowerCase();
    const teamBKey = `team${parts[4] || ""}`.toLowerCase();
    const teamAPlayers = selection?.[teamAKey] || [];
    const teamBPlayers = selection?.[teamBKey] || [];
    const units = getMatchUnits(matchup.result);
    teamAPlayers.forEach((id) => { summary[id] = (summary[id] || 0) + units; });
    teamBPlayers.forEach((id) => { summary[id] = (summary[id] || 0) - units; });
  });

  const wheel = selection?.team1 || [];
  const team1Names = wheel
    .map((id) => players.find((p) => p.id === id)?.name || id)
    .join(" / ");
  const team1Total = wheel.reduce((sum, id) => sum + (summary[id] || 0), 0);
  const perPlayerRaw = wheel.length > 0 ? team1Total / wheel.length : 0;
  const perPlayer = perPlayerRaw > 0 ? `+${perPlayerRaw}` : `${perPlayerRaw}`;

  const otherPlayers = activePlayers.filter((p) => !wheel.includes(p.id));

  const birdieSummaryText = activePlayers
    .map((player) => {
      const birdieEntries = birdieResults.filter(
        (b) =>
          b.source === "match-birdie" &&
          b.playerId === player.id &&
          Number(b.amount) > 0
      );
      if (!birdieEntries.length) return null;
      const value = birdieEntries.reduce((sum, b) => sum + Number(b.amount), 0);
      return `${player.name} ${value > 0 ? "wins" : "loses"} ${Math.abs(value)}`;
    })
    .filter(Boolean)
    .join(", ");

  return (
    <div className="app-card">
      <h3 style={{ marginTop: 0 }}>
        Game {pendingNextGameIndex} Complete
      </h3>

      <div style={{ marginBottom: 8 }}>
        <div>
          <strong>
            {team1Names} {team1Total >= 0 ? "win" : "lose"} {Math.abs(team1Total)} bets ({perPlayer} each)
          </strong>
        </div>

        <div style={{ marginTop: 4 }}>
          {otherPlayers
            .map((player) => {
              const value = summary[player.id] || 0;
              if (value === 0) return `${player.name} even`;
              return `${player.name} ${value > 0 ? "wins" : "loses"} ${Math.abs(value)}`;
            })
            .join(", ")}
        </div>

        {birdieSummaryText && (
          <div style={{ marginTop: 4 }}>
            Birdies: {birdieSummaryText}
          </div>
        )}

        <div style={{ marginTop: 8 }}>
          Review the completed game before choosing teams for the next game.
        </div>

        {(completedGameResult?.matches || []).map((matchup, matchupIndex) => {
          const parts = matchup.label.split(" ");
          const teamAKey = `team${parts[1] || ""}`.toLowerCase();
          const teamBKey = `team${parts[4] || ""}`.toLowerCase();
          const teamA = selection?.[teamAKey] || [];
          const teamB = selection?.[teamBKey] || [];
          if (teamA.length === 0 || teamB.length === 0) return null;
          return (
            <CompletedTeamGameScorecard
              key={`${completedGameIndex}-${matchupIndex}`}
              start={completedGameResult.start}
              end={completedGameResult.end}
              matchup={matchup}
              teamA={teamA}
              teamB={teamB}
              teamAName={teamA.map(id => players.find(p => p.id === id)?.name || id).join(" / ")}
              teamBName={teamB.map(id => players.find(p => p.id === id)?.name || id).join(" / ")}
              players={players}
              course={course}
              scores={scores}
              handicapMode={handicapMode}
              getHandicapStrokesFn={teamContext.getHandicapStrokesFn}
              noPar3Strokes={noPar3TeamGame}
            />
          );
        })}

        <button
          onClick={() => setShowProjectedSettlement((prev) => !prev)}
          style={{ marginTop: 8, marginRight: 8 }}
        >
          {showProjectedSettlement ? "Hide Projected Settlement" : "Projected Settlement"}
        </button>

        {showProjectedSettlement && (
          <div style={{ marginTop: 8 }}>
            {activePlayers.map((player) => {
              const amount = leaderboard[player.id] ?? 0;
              return (
                <div key={player.id}>
                  {player.name}: ${amount}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <button
        onClick={() => {
          setFocusGameTarget({
            gameIndex: pendingNextGameIndex,
            nonce: Date.now(),
          });
          setScreen("setup");
          setShowProjectedSettlement(false);
        }}
      >
        Choose Teams for Game {pendingNextGameIndex + 1}
      </button>
    </div>
  );
})()}
{/* ── MATCH STATUS ── */}
{enableTeamGame && teamGameResults.some(g => (g.matches || []).length > 0) && (
  <div className="app-card" style={{ marginBottom: 12 }}>
    <div style={{ fontWeight: "bold", marginBottom: 8 }}>Round Match Status</div>
    {teamGameResults.map((game, gameIndex) => {
      const selection = getTeamGameSelection(gameIndex);
      if (!selection || !(game.matches || []).length) return null;

      return (
        <div key={gameIndex} style={{ marginBottom: gameIndex < teamGameResults.length - 1 ? 12 : 0 }}>
          {(game.matches || []).map((matchup, mIdx) => {
            const parts = matchup.label.split(" ");
            const teamAKey = `team${parts[1] || ""}`.toLowerCase();
            const teamBKey = `team${parts[4] || ""}`.toLowerCase();
            const teamA = (selection?.[teamAKey] || []).filter(Boolean);
            const teamB = (selection?.[teamBKey] || []).filter(Boolean);
            const teamAName = teamA.map(id => players.find(p => p.id === id)?.name || id).join("/");
            const teamBName = teamB.map(id => players.find(p => p.id === id)?.name || id).join("/");

            return renderTeamMatchupStatus(matchup, teamAName, teamBName, mIdx, game.start, game.end, scores);
          })}
        </div>
      );
    })}
  </div>
)}

{enableTeamGame && (
  <div className="app-card" style={{ marginBottom: 12 }}>
    <div style={{ fontWeight: "bold", marginBottom: 8, fontSize: 16 }}>Team Game Standing</div>
    {activePlayers.map((player) => {
      // Wolf: teamGameResults is never populated (Wolf has no fixed matchups
      // to iterate) — read straight from the already-correct ledger instead
      // of re-deriving from data that doesn't exist for this format.
      let netTotal = teamGameFormat === "wolf"
        ? Number(computedResults.playerLedger.find((r) => r.playerId === player.id)?.mainGame || 0)
        : 0;

      if (teamGameFormat !== "wolf") {
        teamGames.forEach((game, gameIndex) => {
          const gameResult = teamGameResults.find((r) => r.index === gameIndex);
          const selection = getTeamGameSelection(gameIndex);
          (gameResult?.matches || []).forEach((matchup) => {
            const parts = matchup.label.split(" ");
            const teamAKey = `team${parts[1] || ""}`.toLowerCase();
            const teamBKey = `team${parts[4] || ""}`.toLowerCase();
            const teamAPlayers = selection?.[teamAKey] || [];
            const teamBPlayers = selection?.[teamBKey] || [];
            const units = getMatchUnits(matchup.result);
            if (teamAPlayers.includes(player.id)) netTotal += units;
            if (teamBPlayers.includes(player.id)) netTotal -= units;
          });
        });
      }

      const color = netTotal > 0 ? "#137333" : netTotal < 0 ? "#b3261e" : "#666";
      const label = teamGameFormat === "wolf"
        ? (netTotal > 0 ? `+$${netTotal.toFixed(2)}` : netTotal < 0 ? `-$${Math.abs(netTotal).toFixed(2)}` : "even")
        : (netTotal > 0 ? `+${netTotal} bets` : netTotal < 0 ? `${netTotal} bets` : "even");
      return (
        <div key={player.id} style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
          <span style={{ fontSize: 15 }}>{player.name}</span>
          <span style={{ fontWeight: "bold", color, fontSize: 15 }}>{label}</span>
        </div>
      );
    })}
  </div>
)}

{/* ── POINTS GAME STATUS (9/12/20-Point) ── */}
{matchResults.filter(({ match, result }) => match?.gameType === "ninePoint" && result?.totalsByPlayerId).length > 0 && (
  <div className="app-card" style={{ marginBottom: 12 }}>
    {matchResults
      .filter(({ match, result }) => match?.gameType === "ninePoint" && result?.totalsByPlayerId)
      .map(({ match, result }) => {
        const playerIds = getNinePointPlayerIds(match);
        const scale = NINE_POINT_SCALES[playerIds.length];
        const gameLabel = scale ? `${scale.reduce((a, b) => a + b, 0)}-Point Standing` : "Points Standing";
        const sorted = [...playerIds].sort(
          (a, b) => (result.totalsByPlayerId[b] ?? 0) - (result.totalsByPlayerId[a] ?? 0)
        );
        return (
          <div key={match.id}>
            <div style={{ fontWeight: "bold", marginBottom: 8 }}>{gameLabel}</div>
            {sorted.map((playerId) => {
              const pts = result.totalsByPlayerId[playerId] ?? 0;
              const name = players.find((p) => p.id === playerId)?.name || playerId;
              const color = pts > 0 ? "#137333" : pts < 0 ? "#b3261e" : "#666";
              return (
                <div key={playerId} style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
                  <span>{name}</span>
                  <span style={{ fontWeight: "bold", color }}>{pts} pts</span>
                </div>
              );
            })}
          </div>
        );
      })}
  </div>
)}


{birdiesEnabled && (
  <div style={{ border: "1px solid #ccc", padding: 12, marginBottom: 12 }}>
    <h3 style={{ marginTop: 0 }}>Birdies (Gross Side Bet)</h3>

    {activePlayers.map((player) => {
  const birdieHoles = [];

  for (let hole = 1; hole <= 18; hole += 1) {
    const score = scores[hole]?.[player.id];
    const par = Number(course.pars?.[hole - 1]);

    if (
      birdiesEnabled &&
      score != null &&
      Number(score) <= par - 1
    ) {
      birdieHoles.push(hole);
    }
  }

  if (birdieHoles.length === 0) return null;

  return (
    <div key={player.id}>
      {player.name}: holes {birdieHoles.join(", ")}
    </div>
  );
})}
  </div>
)}

<div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
  <button className="secondary-button" onClick={backToSetup}>Edit Setup</button>
<button className="secondary-button" onClick={goToResults}>Final Results</button>
  <button
  className="secondary-button"
  onClick={() => setShowScorecardEdit((prev) => !prev)}
>
    {showScorecardEdit ? "Hide Scorecard" : "Edit Scorecard"}
  </button>
</div>

{showScorecardEdit && (
  <div className="app-card">
    <h3 style={{ marginTop: 0 }}>Edit Scorecard</h3>

    <ScoresGrid
      players={enableTeamGame ? players : activePlayers}
      scores={scores}
      onSetScore={setScore}
      course={course}
      handicapMode={handicapMode}
      getHandicapStrokesFn={teamContext.getHandicapStrokesFn}
    />
  </div>
)}

    </>
  )}
{screen === "results" && (
  <>
  <ResultsScreen
    roundFinished={completedAt != null}
    players={activePlayers}
    leaderboard={leaderboard}
    computedResults={computedResults}
    roundSummaryRows={roundSummaryRows}
    enableTeamGame={enableTeamGame}
    scores={scores}
    course={course}
    matches={matches}
    matchResults={matchResults}
    birdieResults={birdieResults}
    teamGames={teamGames}
    teamGameResults={teamGameResults}
    getTeamGameSelection={getTeamGameSelection}
    handicapMode={handicapMode}
    teamGameUnitAmount={teamGameUnitAmount}
    noPar3TeamGame={noPar3TeamGame}
    goToLive={goToLive}
    backToSetup={backToSetup}
    onUpdateScore={setScore}
    onSaveRound={saveRoundFromResults}
    roundName={roundName}
    savedRounds={savedRounds}
    skinsResults={skinsResults}
    skinsEnabled={skinsEnabled}
    skinsConfig={skinsConfig}
    getHandicapStrokesFn={teamContext.getHandicapStrokesFn}
    segmentBirdieAmounts={segmentBirdieAmounts}
    roundCode={roundCode}
    handicapDistribution={handicapDistribution}
    teamGameFormat={teamGameFormat}
    wolfHoles={wolfHoles}
    teamMatchConfig={teamMatchConfig}
    isJoiner={isJoiner}
    onRefresh={() => {
      if (roundCode) {
        const fetchedFor = roundCode;
        fetchRound(roundCode)
          .then(result => {
            if (roundCodeRef.current !== fetchedFor) return; // stale — round changed while in flight
            if (result?.data) {
              if (!lastSyncedAt.current || result.updated_at > lastSyncedAt.current) {
                lastSyncedAt.current = result.updated_at;
              }
              applyRoundSnapshot(result.data, undefined, true);
            }
          })
          .catch(() => {});
      }
    }}
  />
  <VegasWheelShadow
    enableTeamGame={enableTeamGame}
    teamGameFormat={teamGameFormat}
    teamGames={teamGames}
    nonPressTeamSelection={teamGameFormat !== "press" ? getTeamGameSelection(0) : null}
    splitByHalf={!!teamMatchConfig.splitByHalf}
    players={activePlayers}
    teamContext={teamContext}
  />
  </>
)}

{screen === "join" && (
  <JoinRound
    onBack={() => setScreen("setup")}
    onJoinSuccess={(code, data) => {
      if (data) {
        applyRoundSnapshot(data, "Joined round loaded.");
        setRoundCode(code);
        localStorage.setItem(ATTACHED_ROUND_KEY, code);
        setIsJoiner(true);
        setCanEditJoined(false);
        localStorage.setItem("golf-betting-is-joiner-v1", "true");
        // Final Final (Sep 2026): nothing stops someone from typing an F
        // record's code into a normal Join, so detect it here the same
        // way Admin's join does — the write-level guard blocks it
        // regardless, but this keeps the UI honest too.
        setIsFinalRecord(!!data.isFinalRecord);
        setFinalRecordOriginalCode(data.isFinalRecord ? data.originalRoundCode : null);
        if (data.isFinalRecord) {
          localStorage.setItem("golf-betting-is-final-record-v1", "true");
          localStorage.setItem("golf-betting-final-record-original-v1", data.originalRoundCode || "");
        } else {
          localStorage.removeItem("golf-betting-is-final-record-v1");
          localStorage.removeItem("golf-betting-final-record-original-v1");
        }
        setScreen("results");
      }
    }}
  />
)}

{screen === "history" && (
  <HistoryScreen
    savedRounds={savedRounds}
    onBack={() => setScreen("setup")}
    fetchStatsRounds={fetchStatsRounds}
    onLoadRound={(round) => {
      if (round?.data) {
        applyRoundSnapshot(round.data);
        setScreen("results");
      }
    }}
  />
)}

{screen === "qa" && (
  <QAScreen onBack={() => setScreen("setup")} roundCode={roundCode} />
)}

{screen === "admin" && (
  <AdminScreen
    onBack={() => setScreen("setup")}
    onReportBug={() => setShowBugReport(true)}
    deviceId={deviceId}
    onJoinAsAdmin={async (code) => {
      try {
        const result = await fetchRound(code);
        if (result?.data) {
          applyRoundSnapshot(result.data);
          setRoundCode(code);
          localStorage.setItem(ATTACHED_ROUND_KEY, code);
          setIsJoiner(false); // admin gets full access
          setIsFinalRecord(!!result.data.isFinalRecord);
          setFinalRecordOriginalCode(result.data.isFinalRecord ? result.data.originalRoundCode : null);
          if (result.data.isFinalRecord) {
            localStorage.setItem("golf-betting-is-final-record-v1", "true");
            localStorage.setItem("golf-betting-final-record-original-v1", result.data.originalRoundCode || "");
          } else {
            localStorage.removeItem("golf-betting-is-final-record-v1");
            localStorage.removeItem("golf-betting-final-record-original-v1");
          }
          setScreen("results");
          // CONFIRMED REAL BUG, FIXED PROPERLY (Aug 2026): this used to
          // force an explicit write-back of whatever was just fetched,
          // immediately, on every single Admin join — added as a
          // defensive patch for an earlier, never-fully-isolated bug
          // (teamGames[0].holes reverting on join). That write is exactly
          // what caused round 8466's real corruption: Admin joined a
          // LIVE round mid-play, the write raced against the actual
          // player's own newer save, and — because the staleness guard
          // only compared content at matching hole counts for completed
          // rounds — the stale Admin snapshot silently overwrote the
          // real, newer one with zero protection.
          // Joining as Admin to VIEW a round has no legitimate reason to
          // write anything to Supabase at all. Removed entirely rather
          // than making the write "safer" — a write that never happens
          // can't race against anything, which is a stronger guarantee
          // than a smarter guard checking it after the fact. (The
          // roundSync.js staleness guard was also hardened separately,
          // as real defense-in-depth for every other write path — but
          // that's a backstop, not a reason to keep writing here too.)
          // If the original teamGames-reverting symptom this was built
          // for ever reappears, it needs its own fresh, properly-isolated
          // investigation — not another guessed defensive write.
        }
      } catch {
        alert("Could not load round " + code);
      }
    }}
  />
)}

{screen === "trip" && (
  <TripScreen
    deviceId={deviceId}
    onBack={() => setScreen("setup")}
  />
)}

{/* RECENT ROUNDS MODAL */}
{showRecentRounds && recentRounds.length > 0 && (
  <div style={{
    position: "fixed", inset: 0, zIndex: 2000,
    background: "rgba(0,0,0,0.6)",
    display: "flex", alignItems: "flex-end", justifyContent: "center",
  }}>
    <div style={{
      background: "#fff", borderRadius: "16px 16px 0 0",
      width: "100%", maxWidth: 480,
      padding: 24, paddingBottom: 36,
      boxShadow: "0 -4px 24px rgba(0,0,0,0.15)",
    }}>
      <div style={{ fontSize: 18, fontWeight: 700, color: "#1a5c35", marginBottom: 6 }}>
        ☁️ Continue a recent round?
      </div>
      <div style={{ fontSize: 13, color: "#6b7280", marginBottom: 16 }}>
        We found rounds from your device on this course.
      </div>

      <div style={{ maxHeight: "50vh", overflowY: "auto", marginBottom: 8 }}>
      {[...recentRounds]
        .filter(r => Object.keys(r.data?.scores || {}).length > 0)
        .sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at))
        .map(round => {
        const data = round.data || {};
        const name = data.roundName || `Round ${round.code}`;
        const players = (data.allPlayers || []).map(p => p.name).join(", ");
        const date = new Date(round.updated_at).toLocaleDateString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
        const holesPlayed = Object.keys(data.scores || {}).length;

        return (
          <div
            key={round.code}
            onClick={() => {
              applyRoundSnapshot(data, "Round restored from cloud ☁️");
              setRoundCode(round.code);
              localStorage.setItem(ROUND_CODE_KEY, round.code);
              setShowRecentRounds(false);
            }}
            style={{
              padding: "12px 14px", marginBottom: 8,
              border: "1px solid #d1d5db", borderRadius: 10,
              cursor: "pointer", background: "#f9fafb",
            }}
          >
            <div style={{ fontWeight: 700, fontSize: 15, color: "#1a1a1a", marginBottom: 3 }}>{name}</div>
            <div style={{ fontSize: 12, color: "#6b7280" }}>
              {date} · {holesPlayed} holes · {players}
            </div>
            <div style={{ fontSize: 12, color: "#1a5c35", marginTop: 2, fontWeight: 600 }}>
              Code: {round.code}
            </div>
          </div>
        );
      })}
      </div>

      <button
        onClick={() => setShowRecentRounds(false)}
        style={{
          width: "100%", padding: 14, marginTop: 8,
          background: "transparent", border: "1px solid #d1d5db",
          borderRadius: 10, fontSize: 15, fontWeight: 600,
          color: "#6b7280", cursor: "pointer", fontFamily: "inherit",
        }}
      >
        Start fresh
      </button>
    </div>
  </div>
)}

{/* BUG REPORT SLIDE-UP */}
{showBugReport && (
  <BugReportModal
  screen={screen}
  roundCode={roundCode}
  onClose={() => setShowBugReport(false)}
  onOpenQA={() => setScreen("qa")}
  players={players}
/>
)}
  </div>
);
}