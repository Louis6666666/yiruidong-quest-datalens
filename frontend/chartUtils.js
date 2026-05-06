/**
 * Pure functions for adaptive chart settings.
 * Extracted from index.html so they can be unit-tested.
 *
 * These are loaded via <script> in the frontend and also
 * imported directly by node:test in the test suite.
 */

/**
 * Compute adaptive chart settings based on data point count.
 * Returns { axisLabel, dataZoom, gridBottom, showSymbol, symbolSize }.
 *
 * @param {number} count - number of data points (e.g. dates.length)
 * @returns {{ axisLabel: object, dataZoom: Array, gridBottom: number, showSymbol: boolean, symbolSize: number }}
 */
function adaptiveChart(count) {
  const result = { axisLabel: {}, dataZoom: [], gridBottom: 48, showSymbol: true, symbolSize: 4 };
  if (count <= 31) {
    // 1-4 weeks: show all labels normally
    return result;
  }
  if (count <= 90) {
    // 5-12 weeks: interval labels, smaller symbols
    const interval = Math.ceil(count / 12) - 1;
    result.axisLabel = { rotate: 30, interval };
    result.showSymbol = false;
    result.gridBottom = 56;
    return result;
  }
  // 13+ weeks (91+ days): sparse labels, no symbols, add dataZoom slider
  const interval = Math.ceil(count / 10) - 1;
  result.axisLabel = { rotate: 45, interval };
  result.showSymbol = false;
  result.gridBottom = 88;
  result.dataZoom = [
    { type: 'slider', height: 20, bottom: 28, borderColor: '#2a2d3e', backgroundColor: '#1a1d2e',
      fillerColor: 'rgba(59,130,246,0.15)', handleStyle: { color: '#3b82f6' },
      textStyle: { color: '#64748b', fontSize: 10 }, dataBackground: { lineStyle: { color: '#3b82f6' }, areaStyle: { color: '#3b82f622' } },
      start: 0, end: 100 },
  ];
  return result;
}

// eslint-disable-next-line no-undef
if (typeof module !== 'undefined' && module.exports) {
  // Node.js — export for testing
  module.exports = { adaptiveChart };
}
