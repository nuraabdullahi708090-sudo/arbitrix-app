'use strict';

/**
 * The single customer-facing clock for withdrawal records.
 *
 * Every customer surface - Transaction History, the withdrawal emails, the public
 * receipt page and the in-app viewer/PDF - renders the SAME string for the same
 * instant. The database keeps UTC; only the rendering is zoned, and the
 * conversion is done by the runtime's timezone database via `Intl` with an
 * explicit `timeZone` (never by adding an offset to a display value, which would
 * break the moment a zone changed its DST rules).
 *
 * ZONES (one per environment):
 *   production -> Africa/Lagos, labelled "WAT" (management decision).
 *   MARKETING_SANDBOX -> Europe/Amsterdam, NO label: the sandbox is the testing
 *   surface and its customer-facing UI must not print a timezone name. Amsterdam
 *   observes DST, which `Intl` applies automatically (winter UTC+1, summer UTC+2).
 *
 * Because the zone depends on the record's environment, callers pass the zone
 * returned by `displayZoneFor(environment)`; production remains the default so
 * every existing caller is unchanged.
 */

const PRODUCTION_TIME_ZONE = 'Africa/Lagos';
const PRODUCTION_TIME_ZONE_LABEL = 'WAT';
const SANDBOX_TIME_ZONE = 'Europe/Amsterdam';
const SANDBOX_TIME_ZONE_LABEL = '';
const SANDBOX_ENVIRONMENT = 'MARKETING_SANDBOX';

// Back-compatible names for the production zone (historical callers/tests).
const DISPLAY_TIME_ZONE = PRODUCTION_TIME_ZONE;
const DISPLAY_TIME_ZONE_LABEL = PRODUCTION_TIME_ZONE_LABEL;

const ZONES = {
  production: { timeZone: PRODUCTION_TIME_ZONE, label: PRODUCTION_TIME_ZONE_LABEL },
  sandbox: { timeZone: SANDBOX_TIME_ZONE, label: SANDBOX_TIME_ZONE_LABEL }
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The display zone for a user environment; anything unexpected is production. */
function displayZoneFor(environment) {
  return String(environment === null || environment === undefined ? '' : environment)
    .trim().toUpperCase() === SANDBOX_ENVIRONMENT ? ZONES.sandbox : ZONES.production;
}

function zonedParts(date, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
  const parts = {};
  formatter.formatToParts(date).forEach(function (part) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  });
  return parts;
}

/**
 * `06 Dec 2026, 3:07:04 PM WAT` (production) or `06 Dec 2026, 3:07:04 PM`
 * (sandbox: no zone label). Pass the zone from `displayZoneFor()`.
 */
function formatDisplayDateTime(value, zone) {
  if (value === null || value === undefined || value === '') return '';
  const date = value instanceof Date ? value : new Date(value);
  if (!date || Number.isNaN(date.getTime())) return '';
  const resolved = zone && zone.timeZone ? zone : ZONES.production;
  let parts;
  try {
    parts = zonedParts(date, resolved.timeZone);
  } catch (e) {
    // A runtime without a timezone database cannot convert. Say UTC rather than
    // invent an offset; the label always names the zone that is actually shown.
    const iso = date.toISOString();
    return iso.slice(0, 10) + ' ' + iso.slice(11, 19) + ' UTC';
  }
  const month = MONTHS[Number(parts.month) - 1] || parts.month;
  const hour24 = Number(parts.hour);
  const hour12 = ((hour24 + 11) % 12) + 1;
  const meridiem = hour24 < 12 ? 'AM' : 'PM';
  const time = hour12 + ':' + parts.minute + ':' + parts.second + ' ' + meridiem;
  const suffix = resolved.label ? ' ' + resolved.label : '';
  return parts.day + ' ' + month + ' ' + parts.year + ', ' + time + suffix;
}

module.exports = {
  PRODUCTION_TIME_ZONE,
  PRODUCTION_TIME_ZONE_LABEL,
  SANDBOX_TIME_ZONE,
  SANDBOX_TIME_ZONE_LABEL,
  DISPLAY_TIME_ZONE,
  DISPLAY_TIME_ZONE_LABEL,
  displayZoneFor,
  formatDisplayDateTime
};
