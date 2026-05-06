const test = require('node:test');
const assert = require('node:assert/strict');
require('ts-node/register/transpile-only');
require('tsconfig-paths/register');

const {
  buildNextProductFirstBatch,
  removeCompletedProductFromQueue,
} = require('../src/scripts/backfillPlanner');

test('buildNextProductFirstBatch locks the first queued product and gathers all of its weeks', () => {
  const queue = [
    { productIds: ['pixel', 'free'], startDate: '2024-12-02', endDate: '2024-12-08', label: 'W49 both' },
    { productIds: ['pixel'], startDate: '2024-12-09', endDate: '2024-12-15', label: 'W50 pixel' },
    { productIds: ['free'], startDate: '2024-12-16', endDate: '2024-12-22', label: 'W51 free' },
    { productIds: ['pixel', 'free'], startDate: '2025-06-23', endDate: '2025-06-29', label: 'W26 both' },
  ];

  const batch = buildNextProductFirstBatch(queue);

  assert.equal(batch.productId, 'pixel');
  assert.deepEqual(batch.dateRanges.map(r => `${r.startDate}..${r.endDate}`), [
    '2024-12-02..2024-12-08',
    '2024-12-09..2024-12-15',
    '2025-06-23..2025-06-29',
  ]);
});

test('removeCompletedProductFromQueue consumes product-only weeks and preserves mixed weeks for remaining products', () => {
  const queue = [
    { productIds: ['pixel', 'free'], startDate: '2024-12-02', endDate: '2024-12-08', label: 'W49 both' },
    { productIds: ['pixel'], startDate: '2024-12-09', endDate: '2024-12-15', label: 'W50 pixel' },
    { productIds: ['free'], startDate: '2024-12-16', endDate: '2024-12-22', label: 'W51 free' },
  ];

  const remaining = removeCompletedProductFromQueue(queue, 'pixel');

  assert.deepEqual(remaining, [
    { productIds: ['free'], startDate: '2024-12-02', endDate: '2024-12-08', label: 'W49 both' },
    { productIds: ['free'], startDate: '2024-12-16', endDate: '2024-12-22', label: 'W51 free' },
  ]);
});
