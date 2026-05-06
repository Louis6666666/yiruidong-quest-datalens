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
  assert.match(html, /<script src="\.\/periodUtils\.js"><\/script>/);
  assert.match(html, /<script src="\.\/chartUtils\.js"><\/script>\s*<script>/);
});

test('updatePeriodHeader uses selected range helpers instead of allData panel _weekCount', () => {
  const fnMatch = html.match(/function updatePeriodHeader\(\) \{[\s\S]*?\n\}/);
  assert.ok(fnMatch, 'updatePeriodHeader function should exist');
  const fn = fnMatch[0];
  assert.match(fn, /computeSelectedWeekCount\(availableWeeks,\s*selectedStartWeek,\s*selectedEndWeek\)/);
  assert.match(fn, /computePeriodLabels\(wc\)/);
  assert.doesNotMatch(fn, /source\._weekCount/);
});
