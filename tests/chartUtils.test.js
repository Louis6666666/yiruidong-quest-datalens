const test = require('node:test');
const assert = require('node:assert/strict');
const { adaptiveChart } = require('../frontend/chartUtils');

// ─── RED phase: these tests expose the start/end bug ───

test('adaptiveChart(281): dataZoom slider must show full range (start=0, end=100)', () => {
  const r = adaptiveChart(281);
  assert.ok(r.dataZoom.length >= 1, 'should have at least one dataZoom entry');
  const zoom = r.dataZoom[0];
  assert.equal(zoom.type, 'slider', 'dataZoom[0] should be slider type');
  assert.equal(zoom.start, 0, 'start should be 0 to show full range from the left');
  assert.equal(zoom.end, 100, 'end should be 100');
});

test('adaptiveChart(91): dataZoom slider must show full range', () => {
  const r = adaptiveChart(91);
  assert.ok(r.dataZoom.length >= 1);
  assert.equal(r.dataZoom[0].start, 0);
  assert.equal(r.dataZoom[0].end, 100);
});

test('adaptiveChart(150): dataZoom slider must show full range', () => {
  const r = adaptiveChart(150);
  assert.ok(r.dataZoom.length >= 1);
  assert.equal(r.dataZoom[0].start, 0);
  assert.equal(r.dataZoom[0].end, 100);
});

// ─── Structural guarantees: axis labels and slider still exist ───

test('adaptiveChart(281): axisLabel and slider properties are present', () => {
  const r = adaptiveChart(281);
  assert.ok(r.axisLabel, 'axisLabel should exist');
  assert.equal(typeof r.axisLabel.rotate, 'number');
  assert.equal(typeof r.axisLabel.interval, 'number');
  assert.equal(r.showSymbol, false, 'symbols should be hidden for large datasets');
  assert.equal(r.gridBottom, 88);
  const zoom = r.dataZoom[0];
  assert.equal(zoom.type, 'slider');
  assert.equal(zoom.height, 20);
  assert.equal(zoom.bottom, 28);
});

// ─── Small counts: no dataZoom, full range visible by default ───

test('adaptiveChart(20): no dataZoom, default axisLabel', () => {
  const r = adaptiveChart(20);
  assert.deepEqual(r.dataZoom, []);
  assert.deepEqual(r.axisLabel, {});
  assert.equal(r.showSymbol, true);
});

test('adaptiveChart(50): no dataZoom, rotated labels', () => {
  const r = adaptiveChart(50);
  assert.deepEqual(r.dataZoom, []);
  assert.equal(r.axisLabel.rotate, 30);
  assert.equal(r.showSymbol, false);
});
