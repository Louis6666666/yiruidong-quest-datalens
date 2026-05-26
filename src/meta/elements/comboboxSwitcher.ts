/**
 * Combobox switcher — base-layer element.
 *
 * `setComboboxByText` opens a `[role=combobox]` matched by current text
 * pattern, then picks an option by visible name. Used wherever Meta's
 * dashboard uses a dropdown to switch chart view (engagement growth
 * accounting, retention cohort, funnel attribution).
 *
 * Implementation currently lives in src/scraper/analyticsCsvClient.ts.
 */

export { setComboboxByText } from '@scraper/analyticsCsvClient';
