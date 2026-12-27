import { supabase } from "./supabase";

// Generate a short human-readable code like "GOLF-2847"
export function generateRoundCode() {
  return String(Math.floor(1000 + Math.random() * 9000));
}

// Atomically claims a round code by attempting a real INSERT — not a
// SELECT-then-decide check. This is the actual fix for a real gap found
// during a post-incident audit: the previous check-then-use approach had
// a genuine window between "confirmed free" and "actually saved" where a
// second attempt could theoretically slip through, since nothing had
// actually claimed the code yet at the moment it was handed back as safe.
// A plain insert either succeeds (code is now genuinely claimed, atomically,
// in the same operation as the check) or fails with a real, unambiguous
// 23505 unique-violation error if another process claimed it first —
// there's no gap between "looks free" and "is free" for a second caller
// to land in. Returns true if claimed, false if genuinely taken.
async function claimRoundCode(code) {
  const { error } = await supabase
    .from("rounds")
    .insert({ id: code, code: code.toUpperCase(), data: {} });
  if (!error) return true; // claimed — this row is now genuinely ours
  if (error.code === "23505") return false; // genuinely taken by someone else
  throw error; // some other real error — don't guess either way
}

// Generates a round code and atomically claims it before handing it
// back — this is the actual fix for a real, confirmed bug: a brand new
// round silently colliding with an old leftover round sharing the same
// random 4-digit code, corrupting a live scored round with old
// placeholder players and sample scores. Retries a handful of times; if
// Supabase can't be reached at all to verify, falls back to the plain
// random code rather than blocking someone from starting a round over a
// connectivity hiccup — matching the previous behavior as a safe floor,
// not a regression. The initial placeholder row this claims gets fully
// overwritten by the app's first real autosave moments later — this
// function's only job is guaranteeing the code itself is genuinely,
// atomically owned before anything else happens.
export async function generateUniqueRoundCode(maxAttempts = 20, preferredCode = null) {
  // If a specific code is already showing on screen (e.g. optimistically
  // set the instant someone starts typing), try claiming THAT one first
  // rather than always generating a fresh one — otherwise the visible
  // code would flicker to a different number moments later even when the
  // original was completely fine all along.
  if (preferredCode) {
    try {
      const claimed = await claimRoundCode(preferredCode);
      if (claimed) return preferredCode;
    } catch (error) {
      return preferredCode;
    }
  }
  for (let i = 0; i < maxAttempts; i++) {
    const code = generateRoundCode();
    try {
      const claimed = await claimRoundCode(code);
      if (claimed) return code;
    } catch (error) {
      return code; // couldn't verify — don't block starting a round over it
    }
  }
  return generateRoundCode(); // exceedingly unlikely: 20 real collisions in a row
}

// Share a round — create or update in Supabase
export async function shareRound(code, roundData) {
  const { error } = await supabase
    .from("rounds")
    .upsert({
      id: code,
      code,
      data: roundData,
      updated_at: new Date().toISOString(),
    }, { onConflict: "id" });

  if (error) throw error;
}

// The last stored version this device saw for each round code (its
// updated_at value). Used to refuse a write that would overwrite a newer
// version another device saved in the meantime. Set on every fetch and on
// every successful save from this device.
//
// Dec 2026: the copy saved on the phone (localStorage) so that closing and
// reopening the app doesn't forget it. Without this, a reopened phone had no
// record of the server version, skipped the check, and its old copy
// overwrote newer changes (round with 6 deleted matches, round finished on
// another phone).
const SEEN_UPDATED_AT_KEY = "golf-seen-updated-at-v1";

function loadRememberedUpdatedAt() {
  try {
    return JSON.parse(localStorage.getItem(SEEN_UPDATED_AT_KEY) || "{}") || {};
  } catch {
    return {};
  }
}

const seenUpdatedAt = new Map(Object.entries(loadRememberedUpdatedAt()));

// The server version this phone last wrote or restored for a round, or null.
export function getRememberedUpdatedAt(code) {
  return loadRememberedUpdatedAt()[String(code).toUpperCase()] || null;
}

// Record that this phone has the server version `updatedAt` for a round.
export function rememberUpdatedAt(code, updatedAt) {
  if (!code || !updatedAt) return;
  const key = String(code).toUpperCase();
  seenUpdatedAt.set(key, updatedAt);
  try {
    const all = loadRememberedUpdatedAt();
    all[key] = updatedAt;
    localStorage.setItem(SEEN_UPDATED_AT_KEY, JSON.stringify(all));
  } catch {
    // storage full or blocked — the in-memory record still works this session
  }
}

// Fetch a round by code
export async function fetchRound(code) {
  const { data, error } = await supabase
    .from("rounds")
    .select("data, updated_at")
    .eq("code", code.toUpperCase())
    .single();

  if (error) throw error;
  if (data?.updated_at) seenUpdatedAt.set(code.toUpperCase(), data.updated_at);
  return data;
}

// Subscribe to live updates for a specific round.
// Uses a DB-level filter so only changes to THIS round trigger the callback.
export function subscribeToRound(code, onUpdate) {
  const upperCode = code.toUpperCase();

  const channel = supabase
    .channel(`round-${upperCode}`)
    .on(
      "postgres_changes",
      {
        event: "*",
        schema: "public",
        table: "rounds",
        filter: `code=eq.${upperCode}`,
      },
      (payload) => {
        if (payload.new?.data) {
          onUpdate(payload.new.data);
        }
      }
    )
    .subscribe();

  return channel;
}

// Unsubscribe from a channel
export function unsubscribeFromRound(channel) {
  if (channel) supabase.removeChannel(channel);
}

// Get or create a persistent device ID
export function getDeviceId() {
  const KEY = "sc-device-id";
  let id = localStorage.getItem(KEY);
  if (!id) {
    id = "dev-" + Math.random().toString(36).slice(2, 10);
    localStorage.setItem(KEY, id);
  }
  return id;
}

// Fetch recent rounds for this device (last 5)
export async function fetchRecentRounds(deviceId) {
  let query = supabase
    .from("rounds")
    .select("code, data, updated_at")
    .order("updated_at", { ascending: false })
    .limit(10);

  if (deviceId) {
    query = query.eq("device_id", deviceId);
  }

  const { data, error } = await query;
  if (error) throw error;
  return data || [];
}

// Share a round with device ID tagged
// Shared staleness/conflict guard for every function that writes a round's
// `data` to Supabase. Prevents a stale or out-of-sync device from clobbering
// a round that's already further along — or already complete — remotely.
//
// Found July 2026: this guard originally lived ONLY inside
// shareRoundWithDevice. saveRoundToStats (below) is a second, completely
// separate write path to the exact same `rounds` row, upserting
// unconditionally with no check at all. A device sitting on a stale,
// already-completed round (e.g. reopening a bookmarked URL days later,
// silently auto-restoring an old finished round — see CRITICAL_GUARDS.md)
// could hit "Save Round" and blow away the real completed data in Supabase
// with whatever was in local state, no staleness check, no scores-differ
// check, nothing. Confirmed as the likely mechanism behind round 9194
// showing an unexplained partial data change days after it was completed.
// CONFIRMED REAL BUG (Aug 2026): this guard only ever compared
// lastHoleSaved — it had no way to tell "my own round, another of my
// devices is just ahead" (the legitimate case this was built for) apart
// from "a completely different round happens to be sitting under this
// same code" (a genuine collision). In the second case, blocking is
// exactly the wrong response — it permanently traps the local round,
// since the remote data never changes and every future save hits the
// same comparison forever. Confirmed directly: round 8348, an entire
// live round's worth of autosaves silently blocked start to finish,
// no error ever shown, on WiFi the whole time — nothing to do with
// connectivity. Now checks whether the remote round is even the same
// round at all (matching named players, ignoring placeholder names
// like "P1"/"P2") before deciding whether "remote is ahead" means
// "wait" or means "this was never my round to begin with."
export function sameRoundIdentity(localData, remoteData) {
  const realNames = (players) =>
    (players || [])
      .map(p => (p?.name || "").trim())
      .filter(n => n && !/^P\d+$/.test(n));

  const localNames = new Set(realNames(localData.allPlayers));
  const remoteNames = new Set(realNames(remoteData.allPlayers));

  // If either side has no real (named) players yet, there's nothing
  // reliable to compare — don't claim a mismatch off placeholder data.
  if (!localNames.size || !remoteNames.size) return true;

  const overlap = [...localNames].some(n => remoteNames.has(n));
  return overlap;
}

async function shouldBlockRoundWrite(code, roundData) {
  try {
    const { data: existing } = await supabase
      .from("rounds")
      .select("data, updated_at")
      .eq("id", code)
      .single();

    // Compare-before-write: if the stored round has changed since this
    // device last saw it, another device saved over it. Refuse the write
    // rather than overwrite newer data. A device that has never seen the
    // round this session is not blocked by this check.
    const seen = seenUpdatedAt.get(String(code).toUpperCase());
    if (existing?.data && seen && existing.updated_at && existing.updated_at !== seen) {
      console.warn(`[sync] blocked write to ${code}: stored round changed since this device last saw it`);
      return { block: true, reason: "changed-remotely" };
    }

    if (existing?.data) {
      // A finalized record (see finalizeRound/saveRoundRevision) is never
      // overwritten through the normal write path, full stop — no
      // exceptions, regardless of hole counts or content. This is
      // deliberately unconditional and checked first: the whole point of
      // Final Final is that once a version exists, it's permanent, and
      // that guarantee shouldn't depend on every future UI code path
      // remembering to check a flag before calling shareRoundWithDevice.
      // The only way to create a new version is saveRoundRevision, which
      // always inserts a brand-new id and never reaches this function
      // with an existing final record's own id.
      if (existing.data.isFinalRecord) {
        console.warn(`[sync] blocked write to finalized record ${code} — final records are permanent`);
        return { block: true, reason: "finalized" };
      }

      const remoteHole = existing.data.lastHoleSaved ?? -1;
      const localHole = roundData.lastHoleSaved ?? -1;

      // Local is behind — but is this even the same round? If the
      // remote round's real players don't overlap with ours at all,
      // this is a code collision, not a stale device — don't block.
      if (localHole < remoteHole) {
        if (!sameRoundIdentity(roundData, existing.data)) {
          console.warn(`[sync] code ${code} collision detected — remote round has different players, not blocking`);
          return { block: false, reason: "different-round" };
        }
        console.warn(`[sync] Skipping save: local lastHoleSaved=${localHole} < remote=${remoteHole}`);
        return { block: true, reason: "stale-device" };
      }

      // CONFIRMED REAL BUG (Sep 2026): this used to also block when hole
      // counts matched but scores/players differed — treating "someone
      // corrected a value after the fact" identically to "a stale device
      // is overwriting something newer," since the two are structurally
      // indistinguishable from content alone. That silently discarded a
      // real post-round correction with zero feedback: Tim edited scores
      // after a paper-vs-app reconciliation, the group settled up on the
      // corrected numbers, and the app quietly kept serving the old,
      // wrong scores because this exact check rejected the fix.
      //
      // Root cause of the ORIGINAL incident this check was guarding
      // against (Admin-join capturing and later replaying a stale
      // snapshot) was already fixed separately by removing that
      // unconditional write entirely — see onJoinAsAdmin in App.jsx. This
      // check was a second-layer symptom patch on top of that fix, and it
      // was actively causing more harm than the residual risk it covered.
      //
      // Confirmed decision (Tim, Sep 2026): a device holding the round
      // code should always be able to save a correction, at any point,
      // for any reason — paper is the real record, and the app should
      // never silently override the person actually reconciling it.
      // Same-hole-count writes are no longer blocked on content alone.
    }
  } catch {
    // If we can't fetch, proceed with save (don't block on network error)
  }

  return { block: false, reason: null };
}

// Returns { code, blocked, reason } — code is the round code the write
// actually succeeded (or was attempted) under, normally the same code
// passed in, but a different one if a genuine round-code collision was
// detected and auto-resolved (see shouldBlockRoundWrite).
//
// CONFIRMED REAL BUG (Sep 2026): this used to return a bare code string
// whether the write succeeded OR was silently blocked — callers had no
// way to tell the difference, so the UI showed "Synced ✓" even when
// nothing was actually written. That's part of what made the Sep 2026
// reverted-scores incident invisible until the next morning. Every
// caller now must check `.blocked` before showing a success message.
export async function shareRoundWithDevice(code, roundData, deviceId) {
  const { block, reason } = await shouldBlockRoundWrite(code, roundData);
  if (block) return { code, blocked: true, reason };

  let finalCode = code;
  if (reason === "different-round") {
    // A different, unrelated round already owns this code. Generating
    // a fresh one and writing under that instead, rather than silently
    // discarding this round's data or fighting over the same row.
    finalCode = await generateUniqueRoundCode();
    console.warn(`[sync] round code collision — moved from ${code} to ${finalCode}`);
  }

  const { error } = await supabase
    .from("rounds")
    .upsert({
      id: finalCode,
      code: finalCode,
      data: roundData,
      device_id: deviceId,
      updated_at: new Date().toISOString(),
    }, { onConflict: "id" });

  if (error) throw error;

  // Record the stored version we just wrote, so the next save from this
  // device is compared against it, not against an older one. Best-effort:
  // a failure here must not turn a successful save into an error.
  try {
    const { data: stamp } = await supabase
      .from("rounds")
      .select("updated_at")
      .eq("code", finalCode.toUpperCase())
      .single();
    if (stamp?.updated_at) rememberUpdatedAt(finalCode, stamp.updated_at);
  } catch {
    // ignore — next fetch or save will refresh it
  }

  return { code: finalCode, blocked: false, reason: null };
}

// Save a round to Supabase stats (called when "Save to History & Stats" is
// checked). Returns { code, blocked, reason } — see shareRoundWithDevice
// for why callers must check `.blocked` before assuming success.
export async function saveRoundToStats(code, roundData, deviceId) {
  const { block, reason } = await shouldBlockRoundWrite(code, roundData);
  if (block) return { code, blocked: true, reason };

  let finalCode = code;
  if (reason === "different-round") {
    finalCode = await generateUniqueRoundCode();
    console.warn(`[sync] round code collision — moved from ${code} to ${finalCode}`);
  }

  const { error } = await supabase
    .from("rounds")
    .upsert({
      id: finalCode,
      code: finalCode,
      data: roundData,
      device_id: deviceId,
      save_to_stats: true,
      updated_at: new Date().toISOString(),
    }, { onConflict: "id" });

  if (error) throw error;
  return { code: finalCode, blocked: false, reason: null };
}

// Fetch all rounds marked save_to_stats for Stats screen
export async function fetchStatsRounds() {
  const { data, error } = await supabase
    .from("rounds")
    .select("code, data, updated_at")
    .eq("save_to_stats", true)
    .order("updated_at", { ascending: false });

  if (error) throw error;
  return data || [];
}

// Save a course to the course library
export async function saveCourseToLibrary(course, createdBy, deviceId) {
  const { data, error } = await supabase
    .from("courses")
    .upsert({
      name: course.name,
      city: course.city || "",
      state: course.state || "",
      pars: course.pars,
      hcp: course.hcp,
      created_by: createdBy || "Anonymous",
      device_id: deviceId || null,
    }, { onConflict: "name" })
    .select();

  if (error) throw error;
  return data?.[0];
}

// Update an existing course (owner or admin)
export async function updateCourseInLibrary(courseId, course, deviceId, adminPin) {
  const ADMIN_PIN = "1234"; // must match AdminScreen
  const isAdmin = adminPin === ADMIN_PIN;

  // Verify ownership if not admin
  if (!isAdmin) {
    const { data: existing } = await supabase
      .from("courses")
      .select("device_id")
      .eq("id", courseId)
      .single();

    if (!existing || existing.device_id !== deviceId) {
      throw new Error("not_owner");
    }
  }

  const { data, error } = await supabase
    .from("courses")
    .update({
      city: course.city || "",
      state: course.state || "",
      pars: course.pars,
      hcp: course.hcp,
    })
    .eq("id", courseId)
    .select();

  if (error) throw error;
  return data?.[0];
}

export async function deleteCourseFromLibrary(courseId, deviceId, adminPin) {
  const ADMIN_PIN = "1234";
  const isAdmin = adminPin === ADMIN_PIN;

  if (!isAdmin) {
    const { data: existing } = await supabase
      .from("courses")
      .select("device_id")
      .eq("id", courseId)
      .single();

    if (!existing || existing.device_id !== deviceId) {
      throw new Error("not_owner");
    }
  }

  const { error } = await supabase.from("courses").delete().eq("id", courseId);
  if (error) throw error;
  return true;
}

// Search courses by name
export async function searchCourses(query) {
  const { data, error } = await supabase
    .from("courses")
    .select("*")
    .ilike("name", `%${query}%`)
    .order("name", { ascending: true });

  if (error) throw error;
  return data || [];
}

// Increment use count when a course is loaded
export async function incrementCourseUse(courseId) {
  await supabase.rpc("increment_course_use", { course_id: courseId }).catch(() => {});
}

// ── GROUP TEMPLATES ──────────────────────────────────────────────────────────

// Save a group template to Supabase
export async function saveTemplate(template, deviceId) {
  const { data, error } = await supabase
    .from("group_templates")
    .upsert({
      ...template,
      device_id: deviceId,
      updated_at: new Date().toISOString(),
    }, { onConflict: "id" })
    .select();

  if (error) throw error;
  return data?.[0];
}

// Fetch private templates for this device
export async function fetchMyTemplates(deviceId) {
  const { data, error } = await supabase
    .from("group_templates")
    .select("*")
    .eq("device_id", deviceId)
    .order("updated_at", { ascending: false });

  if (error) throw error;
  return data || [];
}

// Search public templates by name. sortBy controls ordering — see
// SORTABLE_TEMPLATE_FIELDS below. Confirmed fix (Tim, Sep 2026): the old
// hardcoded "most used, top 10" behavior meant any brand-new public
// template (use_count starts at 0) was invisible when browsing with an
// empty search, since it always lost the ranking against every
// already-established template and got cut off by the 10-item cap. The
// cap itself wasn't the bug — hiding new content by default was. Raised
// to 100 (a real safeguard against an unbounded query as templates
// accumulate over years) and sorting is now explicit, not fixed.
export async function searchTemplates(query, sortBy = "use_count") {
  const sortColumn = { newest: "created_at", oldest: "created_at", use_count: "use_count", name: "name" }[sortBy] || "use_count";
  const ascending = sortBy === "oldest" || sortBy === "name";
  const { data, error } = await supabase
    .from("group_templates")
    .select("*")
    .eq("is_public", true)
    .ilike("name", `%${query}%`)
    .order(sortColumn, { ascending })
    .limit(100);

  if (error) throw error;
  return data || [];
}

// Increment use count for a template
export async function incrementTemplateUse(templateId) {
  await supabase.rpc("increment_template_use", { template_id: templateId }).catch(() => {});
}

// Delete a template
export async function deleteTemplate(templateId, deviceId) {
  const { error } = await supabase
    .from("group_templates")
    .delete()
    .eq("id", templateId)
    .eq("device_id", deviceId);

  if (error) throw error;
}

// ── ADMIN ─────────────────────────────────────────────────────────────────────

// Fetch all rounds updated in the last N hours (for admin view)
export async function fetchActiveRounds(hoursAgo = 4) {
  const since = new Date(Date.now() - hoursAgo * 60 * 60 * 1000).toISOString();
  const { data, error } = await supabase
    .from("rounds")
    .select("code, data, device_id, updated_at")
    .gte("updated_at", since)
    .order("updated_at", { ascending: false })
    .limit(50);

  if (error) throw error;
  return data || [];
}

// Check if a course name already exists
export async function checkCourseExists(name) {
  const { data, error } = await supabase
    .from("courses")
    .select("id, name, city, state, pars, hcp")
    .ilike("name", name.trim())
    .limit(1);

  if (error) throw error;
  return data?.[0] || null;
}

// ── TRIPS ─────────────────────────────────────────────────────────────────────

export async function deleteTrip(tripId) {
  await supabase.from('trip_players').delete().eq('trip_id', tripId);
  await supabase.from('trip_rounds').delete().eq('trip_id', tripId);
  await supabase.from('trip_games').delete().eq('trip_id', tripId);
  const { error } = await supabase.from('trips').delete().eq('id', tripId);
  if (error) throw error;
}

export async function createTrip(trip, deviceId) {
  const { data, error } = await supabase
    .from('trips')
    .insert({ ...trip, device_id: deviceId, updated_at: new Date().toISOString() })
    .select();
  if (error) throw error;
  return data?.[0];
}

export async function fetchMyTrips(deviceId) {
  const { data, error } = await supabase
    .from('trips')
    .select('*')
    .eq('device_id', deviceId)
    .order('updated_at', { ascending: false });
  if (error) throw error;
  return data || [];
}

export async function fetchTrip(tripId) {
  const { data, error } = await supabase
    .from('trips')
    .select('*')
    .eq('id', tripId)
    .single();
  if (error) throw error;
  return data;
}

export async function saveTripPlayers(tripId, players) {
  const { error: delError } = await supabase.from('trip_players').delete().eq('trip_id', tripId);
  if (delError) throw delError;
  if (!players.length) return;
  const { error } = await supabase.from('trip_players').insert(
    players.map((p, i) => ({
      ...p,
      trip_id: tripId,
      sort_order: i,
      hcp_index: p.hcp_index === "" || p.hcp_index == null ? null : Number(p.hcp_index),
    }))
  );
  if (error) throw error;
}

export async function fetchTripPlayers(tripId) {
  const { data, error } = await supabase
    .from('trip_players')
    .select('*')
    .eq('trip_id', tripId)
    .order('sort_order');
  if (error) throw error;
  return data || [];
}

export async function saveTripRound(round) {
  const { data, error } = await supabase
    .from('trip_rounds')
    .upsert(round, { onConflict: 'id' })
    .select();
  if (error) throw error;
  return data?.[0];
}

export async function fetchTripRounds(tripId) {
  const { data, error } = await supabase
    .from('trip_rounds')
    .select('*')
    .eq('trip_id', tripId)
    .order('round_number');
  if (error) throw error;
  return data || [];
}

export async function saveTripGames(tripId, games) {
  await supabase.from('trip_games').delete().eq('trip_id', tripId);
  if (!games.length) return;
  const { error } = await supabase.from('trip_games').insert(
    games.map(g => ({ ...g, trip_id: tripId }))
  );
  if (error) throw error;
}

export async function fetchTripGames(tripId) {
  const { data, error } = await supabase
    .from('trip_games')
    .select('*')
    .eq('trip_id', tripId);
  if (error) throw error;
  return data || [];
}

export async function fetchRoundsByCode(codes) {
  if (!codes.length) return [];
  const { data, error } = await supabase
    .from('rounds')
    .select('code, data, updated_at')
    .in('code', codes);
  if (error) throw error;
  return data || [];
}

// Data-integrity safety net for round completion. Fires only when a round
// is about to be marked "completed" (hole 18 saved, completion email sent)
// but real score data is missing for one or more holes/players — the
// documented signature of rounds 1902/8466 (lastHoleSaved: 18 with holes
// 17-18 entirely null). That specific incident's root cause (Admin-join
// force-write) was found and removed entirely — see App.jsx onJoinAsAdmin.
// This is a separate, permanent safety net: it doesn't matter which future
// bug might produce a similarly corrupted state, this catches the symptom
// at the one place it always surfaces (the completion trigger) rather than
// re-diagnosing a new root cause every time. Never throws — logging a
// warning must never block the scorekeeper from finishing their round.
export async function logIncompleteRoundCompletion({ roundCode, missingHoles, playerNames }) {
  try {
    await supabase.from("bug_reports").insert({
      tester_name: "System",
      screen: "Round Complete",
      severity: "broken",
      description: `Round ${roundCode || "unknown"} was marked complete but is missing real scores for hole(s): ${missingHoles.join(", ")}. Players: ${playerNames.join(", ")}. Completion email was suppressed for this round — verify data before trusting the leaderboard.`,
      round_code: roundCode || null,
      app_version: "v1",
    });
  } catch {
    // never throw — this is a diagnostic safety net, not critical path
  }
}

// ── FINAL FINAL ──────────────────────────────────────────────────────────
// A genuinely separate, permanent record of a round's agreed-final result,
// fully decoupled from the live round's ongoing autosave. Confirmed design
// (Tim, Sep 2026), built directly in response to the incident where a
// post-round correction was silently discarded by the sync guard: rather
// than a lock (rejected — no reversibility), finalizing a round creates a
// new row under its own id (`${roundCode}F`), which nothing in the live
// round's sync path ever reads or writes again. Admin-only for now.
//
// Versioning: the first finalize creates `${roundCode}F`. If a mistake is
// later found in that final record, editing it never overwrites it in
// place — an explicit "Save Edits to New Version" action creates
// `${roundCode}F2`, then `F3`, and so on. Every version that ever existed
// stays permanently retrievable; only the caller's own choice to make a
// new version, never an automatic edit or autosave, creates one.

// Returns the next version's id for a round code, given its existing
// F-suffixed rows (as returned by fetchFinalVersions). The first
// finalization has no numeric suffix at all (`4471F`, not `4471F1`).
function nextFinalVersionId(roundCode, existingVersions) {
  if (!existingVersions.length) return `${roundCode}F`;
  const numbers = existingVersions.map(v => {
    const suffix = v.code.slice((`${roundCode}F`).length);
    return suffix === "" ? 1 : Number(suffix);
  });
  const nextNumber = Math.max(...numbers) + 1;
  return `${roundCode}F${nextNumber}`;
}

// Fetches every final-record version for a round code, oldest first.
// Returns [] if the round has never been finalized.
export async function fetchFinalVersions(roundCode) {
  const { data, error } = await supabase
    .from("rounds")
    .select("code, data, updated_at")
    .like("code", `${roundCode}F%`)
    .order("updated_at", { ascending: true });
  if (error) throw error;
  return data || [];
}

// Creates the FIRST final record for a round (`${roundCode}F`). Insert-only
// — if `${roundCode}F` already exists, this fails loudly (a real Postgres
// unique-violation error) rather than silently overwriting an
// already-finalized result. Callers should check fetchFinalVersions first
// and route to saveRoundRevision instead if a final record already exists.
export async function finalizeRound(roundCode, roundData, deviceId) {
  const finalId = `${roundCode}F`;
  const { error } = await supabase
    .from("rounds")
    .insert({
      id: finalId,
      code: finalId,
      data: { ...roundData, originalRoundCode: roundCode, isFinalRecord: true, finalizedAt: new Date().toISOString() },
      device_id: deviceId,
      save_to_stats: true,
      updated_at: new Date().toISOString(),
    });
  if (error) throw error;
  return finalId;
}

// Creates a NEW version of an already-finalized round (`${roundCode}F2`,
// `F3`, ...) from an edit made to a previous version. Always an insert of
// a brand-new row — the version being edited is never touched, permanent
// and unaffected regardless of what happens afterward. Only ever called
// from an explicit "Save Edits to New Version" action, never automatically.
export async function saveRoundRevision(roundCode, roundData, deviceId) {
  const existingVersions = await fetchFinalVersions(roundCode);
  const newId = nextFinalVersionId(roundCode, existingVersions);
  const { error } = await supabase
    .from("rounds")
    .insert({
      id: newId,
      code: newId,
      data: { ...roundData, originalRoundCode: roundCode, isFinalRecord: true, finalizedAt: new Date().toISOString() },
      device_id: deviceId,
      save_to_stats: true,
      updated_at: new Date().toISOString(),
    });
  if (error) throw error;
  return newId;
}
