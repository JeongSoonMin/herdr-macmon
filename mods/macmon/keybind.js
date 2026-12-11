// Pure planning logic for macmon's one-time self-registration of its toggle
// shortcut. No herdr/fs imports, so this file is unit-testable under plain Node.
// The IO wrapper (ensureKeyBinding) lives in main.js.

export const MACMON_TOGGLE_ACTION = "layout.toggle:macmon";
export const MACMON_CHORD = "cmd-shift-m";

function actionMatches(action, target) {
  if (typeof action === "string") return action === target;
  if (action && typeof action === "object") {
    try {
      return JSON.stringify(action).includes(target);
    } catch {
      return false;
    }
  }
  return false;
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

// Decide what to do with a parsed keys.json object. Never mutates the input.
// Returns one of:
//   { status: "already-bound" }              — the action is bound somewhere; nothing to do.
//   { status: "chord-taken", where }         — the chord exists in some section with another
//                                              action; we never overwrite or shadow it.
//   { status: "register", updatedKeys }      — safe to add; updatedKeys is a deep copy with
//                                              global[chord] = action set.
//   { status: "invalid" }                    — input is not a JSON object (corrupt file);
//                                              caller must leave the file untouched.
export function planKeyRegistration(
  keysObj,
  chord = MACMON_CHORD,
  action = MACMON_TOGGLE_ACTION,
) {
  if (!isPlainObject(keysObj)) return { status: "invalid" };

  // 1) Already bound anywhere? (any section, string or object-form action)
  for (const [section, bindings] of Object.entries(keysObj)) {
    if (!isPlainObject(bindings)) continue;
    for (const bound of Object.values(bindings)) {
      if (actionMatches(bound, action)) return { status: "already-bound" };
    }
  }

  // 2) Chord taken anywhere? Key precedence is terminal > layout:<name> > global,
  //    so a binding in another section would shadow or half-shadow the global one.
  //    Treat any existing use of the chord as "taken" and skip registration.
  for (const [section, bindings] of Object.entries(keysObj)) {
    if (!isPlainObject(bindings)) continue;
    if (bindings[chord] !== undefined) return { status: "chord-taken", where: section };
  }

  // 3) Free — build the merged copy without touching the original.
  const updatedKeys = JSON.parse(JSON.stringify(keysObj));
  if (!isPlainObject(updatedKeys.global)) updatedKeys.global = {};
  updatedKeys.global[chord] = action;
  return { status: "register", updatedKeys };
}