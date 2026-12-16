import { excludedDealIds } from "@/lib/amocrm/exclusions";
import { AUDIT_TAB } from "@/lib/google/manager-audit";
import { MANAGER_TABS } from "@/lib/google/manager-kpi";
import { getSheetsClient } from "@/lib/google/sheets";
import { forgetReportRows } from "@/lib/repositories";

type Tab = { name: string; idColumn: string; end: string };
type Report = { spreadsheetId: string; tabs: Tab[] };
type Row = { id: number; range: string };

// Include current webhook and sheet jobs even for a change of owner without a
// stage change. Rotate through older deals to recover from missed notifications.
export function reportBatch(ids: Set<number>, priority: number[], minute: number) {
  const start = minute % Math.max(1, Math.ceil(ids.size / 60)) * 60;
  const older = [...ids].sort((a, b) => a - b).slice(start, start + 60);
  return [...new Set([...priority.filter(id => ids.has(id)), ...older])];
}

export async function syncReportExclusions(priority: number[], budgetMs: number, dryRun = false) {
  const signal = AbortSignal.timeout(budgetMs);
  const { client, env } = getSheetsClient();
  const api = client.spreadsheets.values;
  const main: Report = { spreadsheetId: env.GOOGLE_SHEETS_SPREADSHEET_ID, tabs: [
    { name: env.GOOGLE_SHEETS_KP_TAB, idColumn: "G", end: "G" },
    { name: env.GOOGLE_SHEETS_ZP_TAB, idColumn: "F", end: "H" }
  ] };
  if (process.env.GOOGLE_MANAGER_AUDIT_FROM?.trim()) {
    main.tabs.push({ name: AUDIT_TAB, idColumn: "H", end: "K" });
  }
  const books = [main];
  const managers = process.env.GOOGLE_MANAGER_KPI_SPREADSHEET_ID?.trim();
  if (managers === main.spreadsheetId) throw new Error("Expected separate manager reports");
  if (managers) books.push({
    spreadsheetId: managers, tabs: MANAGER_TABS.map(name => ({ name, idColumn: "F", end: "H" }))
  });

  async function read({ spreadsheetId, tabs }: Report): Promise<Row[]> {
    const titles = tabs.map(t => `'${t.name.replaceAll("'", "''")}'!`);
    const ranges = tabs.map(({ idColumn }, i) => `${titles[i]}${idColumn}:${idColumn}`);
    const { data } = await api.batchGet({ spreadsheetId, ranges, valueRenderOption: "FORMULA" }, { signal });
    const rows: Row[] = [];
    for (const [i, tab] of tabs.entries()) {
      const values = data.valueRanges?.[i]?.values;
      if (!values?.length) continue;
      if (values[0][0] !== "ID сделки") throw new Error(`Unexpected ID column on ${tab.name}`);
      for (let j = 1; j < values.length; j++) {
        const id = Number(values[j][0]);
        if (Number.isSafeInteger(id) && id > 0) rows.push({ id, range: `${titles[i]}A${j + 1}:${tab.end}${j + 1}` });
      }
    }
    return rows;
  }

  const initial = await Promise.all(books.map(read));
  const ids = new Set(initial.flat().map(row => row.id));
  const batch = reportBatch(ids, priority, Math.floor(Date.now() / 60000));
  const excluded = await excludedDealIds(batch, signal);
  let removed = 0;
  if (excluded.size) {
    // Reset pointers first. If a write fails, the remaining IDs will be
    // discovered again. Never shift unrelated rows or clear a cached address.
    if (!dryRun) await forgetReportRows([...excluded]);
    for (const [i, book] of books.entries()) {
      if (!initial[i].some(row => excluded.has(row.id))) continue;
      const ranges = (await read(book)).filter(row => excluded.has(row.id)).map(row => row.range);
      if (!dryRun && ranges.length) {
        await api.batchClear({ spreadsheetId: book.spreadsheetId, requestBody: { ranges } }, { signal, retry: false });
      }
      removed += ranges.length;
    }
  }
  return { checked: batch.length, excluded: excluded.size, removed };
}
