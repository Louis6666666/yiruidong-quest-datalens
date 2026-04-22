export type CsvRow = Record<string, string>;

export function parseCsv(content: string): CsvRow[] {
  const rows = parseCsvRows(content);
  const header = rows.shift();
  if (!header) return [];

  return rows
    .filter(row => row.some(cell => cell.trim() !== ''))
    .map(row => Object.fromEntries(header.map((key, index) => [key, row[index] ?? ''])));
}

export function parseCsvRows(content: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < content.length; i += 1) {
    const char = content[i];
    const next = content[i + 1];

    if (char === '"' && inQuotes && next === '"') {
      cell += '"';
      i += 1;
      continue;
    }

    if (char === '"') {
      inQuotes = !inQuotes;
      continue;
    }

    if (char === ',' && !inQuotes) {
      row.push(cell);
      cell = '';
      continue;
    }

    if ((char === '\n' || char === '\r') && !inQuotes) {
      if (char === '\r' && next === '\n') i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      continue;
    }

    cell += char;
  }

  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  return rows;
}

export function parseNumber(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const cleaned = value
    .replace(/\u00a0/g, ' ')
    .replace(/[$,%"]/g, '')
    .replace(/,/g, '')
    .trim();

  if (!cleaned) return undefined;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function parseInteger(value: string | undefined): number | undefined {
  const parsed = parseNumber(value);
  return parsed === undefined ? undefined : Math.round(parsed);
}

export function parseMoney(value: string | undefined): number | undefined {
  return parseNumber(value);
}

export function parsePercent(value: string | undefined): number | undefined {
  const parsed = parseNumber(value);
  return parsed === undefined ? undefined : parsed / 100;
}

export function requireNumber(value: string | undefined): number {
  return parseNumber(value) ?? 0;
}
