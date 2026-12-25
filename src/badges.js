'use strict';

/**
 * Badge definitions and award logic (MVP set).
 *
 * A badge is a plain string id stored in profile.badges. `evaluate(profile, ctx)`
 * looks at the (already updated) profile and awards any badge whose condition is
 * newly satisfied. It is idempotent: a badge is only ever awarded once.
 *
 * ctx = { family?: string (id of the family just cleared), cleared?: boolean }
 */

const BADGES = [
  {
    id: 'FIRST_LIGHT',
    name: 'First Light',
    hint: 'Clear floor 1 - the tower notices you.',
  },
  {
    id: 'MENDER',
    name: 'Mender',
    hint: 'Clear your first Repair floor.',
  },
  {
    id: 'GOLFER',
    name: 'Golfer',
    hint: 'Clear your first Golf floor.',
  },
  {
    id: 'STREAK_3',
    name: 'Three-Day Flame',
    hint: 'Hold a 3-day Daily Tower streak.',
  },
  {
    id: 'PATHFINDER_5',
    name: 'Pathfinder',
    hint: 'Clear floor 5 of the tower.',
  },
  {
    id: 'ARCHITECT_OF_MINUS',
    name: 'Architect of the Minus',
    hint: 'Find what lives below floor zero.',
  },
  {
    id: 'FLOORWRIGHT',
    name: 'Floorwright',
    hint: 'Have one of your authored floors accepted into the wing.',
  },
];

const CONDITIONS = {
  FIRST_LIGHT: (profile) => profile.max_floor >= 1,
  MENDER: (profile, ctx) => ctx.cleared === true && ctx.family === 'repair',
  GOLFER: (profile, ctx) => ctx.cleared === true && ctx.family === 'golf',
  STREAK_3: (profile) => !!(profile.daily && profile.daily.streak >= 3),
  PATHFINDER_5: (profile) => profile.max_floor >= 5,
  // Never auto-awarded by evaluate(): the basement itself grants this badge
  // when its challenge is solved, so the badge IS the completion marker.
  ARCHITECT_OF_MINUS: () => false,
  // Never auto-awarded by evaluate(): `agent-spire author` grants this once the
  // badge sync sees an accepted floor in the wing attributed to this callsign.
  FLOORWRIGHT: () => false,
};

const BY_ID = {};
for (const badge of BADGES) BY_ID[badge.id] = badge;

function get(id) {
  return BY_ID[id] || null;
}

function earnedIds(profile) {
  const owned = profile && Array.isArray(profile.badges) ? profile.badges : [];
  return BADGES.filter((b) => owned.includes(b.id)).map((b) => b.id);
}

/**
 * Award every badge whose condition now holds.
 * Mutates profile.badges and returns the list of newly earned badge definitions,
 * in definition order.
 */
function evaluate(profile, ctx) {
  const context = ctx || {};
  if (!Array.isArray(profile.badges)) profile.badges = [];
  const newlyEarned = [];
  for (const badge of BADGES) {
    if (profile.badges.includes(badge.id)) continue;
    const condition = CONDITIONS[badge.id];
    if (condition && condition(profile, context)) {
      profile.badges.push(badge.id);
      newlyEarned.push(badge);
    }
  }
  return newlyEarned;
}

module.exports = { BADGES, get, earnedIds, evaluate };
