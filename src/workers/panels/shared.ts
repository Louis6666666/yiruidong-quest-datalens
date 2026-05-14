import type { Page } from 'playwright';
import { env } from '@config/env';
import { captureDashboardPanel, getSnapshotDate, type CapturedJsonResponse } from '@scraper/dashboardClient';
import { getAnalyticsDateRange } from '@scraper/analyticsCsvClient';
import { RateLimitError } from '@scraper/rateLimit';
import type { PanelName, Product } from '../../types/panels';
import type { PanelRawData, PanelScrapeOptions, PanelScrapeResult } from '../types';

type PanelMapper = (responses: CapturedJsonResponse[]) => PanelRawData;

export async function scrapeCapturedPanel(
  page: Page,
  product: Product,
  panel: PanelName,
  mapResponses: PanelMapper,
  options: PanelScrapeOptions = {},
): Promise<PanelScrapeResult> {
  const start = Date.now();

  try {
    const capture = await captureDashboardPanel(page, product, panel);
    const mapped = stripUndefined(mapResponses(capture.selected.length > 0 ? capture.selected : capture.captured));
    const range = getAnalyticsDateRange(options.dateRange);
    const data = {
      product_id: product.id,
      snapshot_date: range.snapshotDate ?? getSnapshotDate(),
      period_days: range.periodDays ?? env.SCRAPER_PERIOD_DAYS,
      ...mapped,
    };

    if (Object.keys(mapped).length === 0) {
      return {
        panel,
        success: false,
        error: [
          `No mappable ${panel} metrics found in captured dashboard responses.`,
          capture.capturePath ? `Capture saved at ${capture.capturePath}.` : undefined,
          `Final URL: ${capture.finalUrl}.`,
        ].filter(Boolean).join(' '),
        duration_ms: Date.now() - start,
      };
    }

    return {
      panel,
      success: true,
      data,
      duration_ms: Date.now() - start,
    };
  } catch (err) {
    if (err instanceof RateLimitError) throw err;
    if (err instanceof Error && err.name === 'PageUnavailableError') throw err;
    return {
      panel,
      success: false,
      error: err instanceof Error ? err.message : String(err),
      duration_ms: Date.now() - start,
    };
  }
}

export function firstNumber(responses: CapturedJsonResponse[], keyHints: string[]): number | undefined {
  for (const response of responses) {
    const found = findNumber(response.body, normalizeHints(keyHints));
    if (found !== undefined) return found;
  }
  return undefined;
}

function normalizeHints(hints: string[]): string[] {
  return hints.map(normalizeKey);
}

function findNumber(value: unknown, normalizedHints: string[]): number | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findNumber(item, normalizedHints);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  if (!value || typeof value !== 'object') return undefined;

  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const normalizedKey = normalizeKey(key);
    const keyMatches = normalizedHints.some(hint => normalizedKey.includes(hint));

    if (keyMatches) {
      const numeric = coerceNumber(child);
      if (numeric !== undefined) return numeric;
    }

    const nested = findNumber(child, normalizedHints);
    if (nested !== undefined) return nested;
  }

  return undefined;
}

function coerceNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;

  if (typeof value === 'string') {
    const cleaned = value.replace(/[$,%\s,]/g, '');
    const parsed = Number(cleaned);
    if (Number.isFinite(parsed)) {
      return value.includes('%') ? parsed / 100 : parsed;
    }
  }

  return undefined;
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Extract a time series array [{date, value}] from captured JSON responses.
 * Searches for arrays of objects containing date and numeric fields matching hints.
 */
export function firstTimeSeries(
  responses: CapturedJsonResponse[],
  keyHints: string[],
  dateKeyHints: string[] = ['date', 'day', 'timestamp', 'period'],
): Array<{ date: string; value: number }> | undefined {
  for (const response of responses) {
    const found = findTimeSeries(response.body, normalizeHints(keyHints), normalizeHints(dateKeyHints));
    if (found && found.length > 0) return found;
  }
  return undefined;
}

function findTimeSeries(
  value: unknown,
  normalizedHints: string[],
  normalizedDateHints: string[],
): Array<{ date: string; value: number }> | undefined {
  if (Array.isArray(value)) {
    // Check if this array looks like a time series: objects with date + numeric field
    if (value.length > 0 && typeof value[0] === 'object' && value[0] !== null) {
      const sample = value[0] as Record<string, unknown>;
      const keys = Object.keys(sample);

      // Find a date-like key
      const dateKey = keys.find(k =>
        normalizedDateHints.some(hint => normalizeKey(k).includes(hint)),
      );

      // Find a value-like key matching our hints
      const valueKey = keys.find(k =>
        normalizedHints.some(hint => normalizeKey(k).includes(hint)),
      );

      if (dateKey && valueKey) {
        const series: Array<{ date: string; value: number }> = [];
        for (const item of value) {
          if (typeof item !== 'object' || item === null) continue;
          const obj = item as Record<string, unknown>;
          const date = String(obj[dateKey] ?? '').slice(0, 10); // YYYY-MM-DD
          const num = coerceNumber(obj[valueKey]);
          if (date && num !== undefined) {
            series.push({ date, value: num });
          }
        }
        if (series.length > 0) return series;
      }
    }

    // Recurse into arrays
    for (const item of value) {
      const found = findTimeSeries(item, normalizedHints, normalizedDateHints);
      if (found && found.length > 0) return found;
    }
    return undefined;
  }

  if (!value || typeof value !== 'object') return undefined;

  for (const child of Object.values(value as Record<string, unknown>)) {
    const found = findTimeSeries(child, normalizedHints, normalizedDateHints);
    if (found && found.length > 0) return found;
  }

  return undefined;
}

function stripUndefined(data: PanelRawData): PanelRawData {
  return Object.fromEntries(
    Object.entries(data).filter(([, value]) => value !== undefined),
  );
}
