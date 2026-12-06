'use strict';

/**
 * The single customer-facing clock for withdrawal records.
 *
 * Every customer surface - Transaction History, the completion email, the public
 * receipt page and the in-app viewer/PDF - renders the SAME string for the same
 * instant, in West Africa Time (Africa/Lagos, UTC+1, no DST), with an explicit
 * "WAT" label so nobody has to guess whose clock it is.
 *
 * The database keeps UTC. Only the rendering is zoned: the conversion is done by
 * the runtime's timezone database via `Intl`, never by adding an offset to a
 * display value (an arithmetic "UTC+1" would silently break if the zone ever
 * gained DST, and it hides the difference between "converted" and "adjusted").
 */

const DISPLAY_TIME_ZONE = 'Africa/Lagos';
const DISPLAY_TIME_ZONE_LABEL = 'WAT';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function zonedParts(date) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: DISPLAY_TIME_ZONE,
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

/** `06 Dec 2026, 3:07:04 PM WAT` - the one string every surface prints. */
function formatDisplayDateTime(value) {
  if (value === null || value === undefined || value === '') return '';
  const date = value instanceof Date ? value : new Date(value);
  if (!date || Number.isNaN(date.getTime())) return '';
  let parts;
  try {
    parts = zonedParts(date);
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
  return parts.day + ' ' + month + ' ' + parts.year + ', ' + time + ' ' + DISPLAY_TIME_ZONE_LABEL;
}

module.exports = {
  DISPLAY_TIME_ZONE,
  DISPLAY_TIME_ZONE_LABEL,
  formatDisplayDateTime
};
