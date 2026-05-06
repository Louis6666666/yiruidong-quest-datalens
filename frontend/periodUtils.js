/**
 * Pure functions for period/week selection display logic.
 * Extracted from index.html so they can be unit-tested.
 *
 * These are loaded via <script> in the frontend and also
 * imported directly by node:test in the test suite.
 */

// eslint-disable-next-line no-undef
if (typeof module !== 'undefined' && module.exports) {
  // Node.js — export for testing
  module.exports = { computeSelectedWeekCount, computePeriodLabels };
}

/**
 * Compute the number of selected weeks based on availableWeeks and the
 * user's selected start/end week identifiers.
 *
 * @param {Array<{monday: string}>} availableWeeks - sorted oldest→newest, each has .monday (YYYY-MM-DD)
 * @param {string} startMonday - monday date of the first selected week
 * @param {string} endMonday   - monday date of the last selected week
 * @returns {number} count of weeks in the inclusive range, or 0 if inputs are invalid
 */
function computeSelectedWeekCount(availableWeeks, startMonday, endMonday) {
  if (!Array.isArray(availableWeeks) || availableWeeks.length === 0) return 0;
  if (!startMonday || !endMonday) return 0;

  const startIdx = availableWeeks.findIndex(w => w.monday === startMonday);
  const endIdx   = availableWeeks.findIndex(w => w.monday === endMonday);

  if (startIdx < 0 || endIdx < 0) return 0;
  // Defensive: if caller swapped start/end, still return a positive count
  return Math.abs(endIdx - startIdx) + 1;
}

/**
 * Build the human-readable period and granularity labels.
 *
 * @param {number} weekCount - number of weeks selected (must be > 0)
 * @returns {{ periodLabel: string, granularityLabel: string }}
 */
function computePeriodLabels(weekCount) {
  if (!weekCount || weekCount <= 0) {
    return { periodLabel: 'No data', granularityLabel: '' };
  }
  const days = weekCount * 7;
  return {
    periodLabel:     `${weekCount} week${weekCount > 1 ? 's' : ''} selected`,
    granularityLabel: `${days} days · daily granularity`,
  };
}
