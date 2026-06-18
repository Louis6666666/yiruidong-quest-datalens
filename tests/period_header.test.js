const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'frontend/index.html'), 'utf8');
const { computeSelectedWeekCount, computePeriodLabels } = require('../frontend/periodUtils');

test('selected week count is based on available week range, not sparse panel weekCount', () => {
  const availableWeeks = Array.from({ length: 77 }, (_, i) => ({ monday: `week-${i}` }));
  assert.equal(computeSelectedWeekCount(availableWeeks, 'week-0', 'week-76'), 77);
  assert.deepEqual(computePeriodLabels(77), {
    periodLabel: '77 weeks selected',
    granularityLabel: '539 days · daily granularity',
  });
});

test('frontend loads period utility before inline dashboard script', () => {
  // periodUtils + chartUtils must load before the inline <script>, but
  // additional external scripts (e.g. comparePage.js) may sit between
  // chartUtils and the inline block.
  assert.match(html, /<script src="\.\/periodUtils\.js"><\/script>/);
  assert.match(html, /<script src="\.\/chartUtils\.js"><\/script>/);
  const periodIdx = html.indexOf('<script src="./periodUtils.js">');
  const chartIdx = html.indexOf('<script src="./chartUtils.js">');
  const inlineIdx = html.indexOf("let PRODUCT_ID = '6743334779111805'");
  assert.ok(periodIdx > 0 && chartIdx > 0 && inlineIdx > 0, 'all three script positions must be located');
  assert.ok(periodIdx < inlineIdx, 'periodUtils must be loaded before the inline dashboard script');
  assert.ok(chartIdx < inlineIdx, 'chartUtils must be loaded before the inline dashboard script');
});

test('updatePeriodHeader uses selected range helpers instead of allData panel _weekCount', () => {
  const fnMatch = html.match(/function updatePeriodHeader\(\) \{[\s\S]*?\n\}/);
  assert.ok(fnMatch, 'updatePeriodHeader function should exist');
  const fn = fnMatch[0];
  assert.match(fn, /computeSelectedWeekCount\(availableWeeks,\s*selectedStartWeek,\s*selectedEndWeek\)/);
  assert.match(fn, /computePeriodLabels\(wc\)/);
  assert.doesNotMatch(fn, /source\._weekCount/);
});
