export type Cell = string | number | Date | null;

// A spreadsheet runs a cell that starts with one of these as a formula. A PR's
// title and a finding can hold text from anyone who can open a PR.
const FORMULA = /^[=+\-@\t\r]/;

function cell(value: Cell): string {
  if (value === null) return "";
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "number") return String(value);
  const safe = FORMULA.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** A CSV file (RFC 4180). */
export const csv = (header: string[], rows: Cell[][]) =>
  [header, ...rows].map((row) => `${row.map(cell).join(",")}\r\n`).join("");
