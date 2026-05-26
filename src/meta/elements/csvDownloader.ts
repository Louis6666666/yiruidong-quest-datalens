/**
 * CSV downloader — base-layer element.
 *
 * `downloadButton(page, index, label, downloads, snapshotDate)` clicks the
 * nth "Download CSV" button on the current page, captures the downloaded
 * file, saves it under `data/captures/csv/{snapshotDate}/`, and pushes a
 * `CsvDownload` record into the supplied array. Used by every collector
 * to fetch the actual CSV content backing the panel's charts.
 *
 * `downloadAllVisible` is the bulk variant that downloads every visible
 * button on the page.
 *
 * Implementation currently lives in src/scraper/analyticsCsvClient.ts.
 */

export { downloadButton, downloadAllVisible } from '@scraper/analyticsCsvClient';
export type { CsvDownload, PanelDownloadResult } from '@scraper/analyticsCsvClient';
