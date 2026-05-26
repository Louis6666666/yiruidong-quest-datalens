/**
 * Human-input primitives — base-layer.
 *
 * Enforces the "between two simulated inputs the gap must be ≥1s" rule
 * (memory `feedback_human_pacing_in_scrapers`). All click/keyboard ops
 * should be paired with one of these helpers.
 *
 *   - `waitAfterInput(page, label, range?)`  pause after .click() / .type()
 *   - `humanScrollIntoView(page, locator, label)` scroll target into view
 *     using a small jittered series of mouse-wheel ticks (not the instant
 *     scrollIntoView which is a bot tell)
 *
 * Implementation currently lives in src/scraper/analyticsCsvClient.ts.
 */

export { waitAfterInput, humanScrollIntoView } from '@scraper/analyticsCsvClient';
