import type { sheets_v4 } from "googleapis";
import { KPI_STAGE_META } from "@/lib/constants/amocrm";
import { getSheetsClient } from "@/lib/google/sheets";
import type { KpiStage, ManagerTab, SheetRowPayload } from "@/lib/types";

export const MANAGER_TABS: readonly ManagerTab[] = ["Татьяна", "Филипп"];
export const MANAGER_HEADERS = [
  "Дата", "Название сделки", "KPI", "Сумма", "Ссылка", "ID сделки", "Дата монтажа", "Деньги получены"
];

type Request = sheets_v4.Schema$Request;
type Cell = string | number | boolean;
type Sheet = {
  id: number;
  capacity: number;
  rows: Cell[][];
  rules?: sheets_v4.Schema$ConditionalFormatRule[];
};
export type ManagerSheets = Record<ManagerTab, Sheet>;
export type ManagerEntry = { dealId: number; stage: KpiStage; manager: ManagerTab | null; row: SheetRowPayload | null };

function dateNumber(value: string) {
  const [day, month, year] = value.split(".").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new Error("Invalid KPI date");
  }
  return date.getTime() / 86400000 + 25569;
}

function writeCells(sheetId: number, rowIndex: number, values: Cell[], columnIndex = 0): Request {
  return {
    updateCells: {
      start: { sheetId, rowIndex, columnIndex },
      fields: "userEnteredValue",
      rows: [{ values: values.map(value => ({
        userEnteredValue: typeof value === "number" ? { numberValue: value } : { stringValue: String(value) }
      })) }]
    }
  };
}

export function initializeManagerTab(sheetId: number): Request[] {
  return [
    writeCells(sheetId, 0, MANAGER_HEADERS),
    { updateSheetProperties: {
      properties: { sheetId, gridProperties: { frozenRowCount: 1 } }, fields: "gridProperties.frozenRowCount"
    } },
    ...[95, 275, 98, 88, 335, 104, 115, 110].map((pixelSize, i) => ({
      updateDimensionProperties: {
        range: { sheetId, dimension: "COLUMNS", startIndex: i, endIndex: i + 1 },
        properties: { pixelSize }, fields: "pixelSize"
      }
    })),
    { updateDimensionProperties: {
      range: { sheetId, dimension: "ROWS", startIndex: 0, endIndex: 1 },
      properties: { pixelSize: 40 }, fields: "pixelSize"
    } },
    { repeatCell: {
      range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 8 },
      cell: { userEnteredFormat: {
        textFormat: { bold: true }, verticalAlignment: "MIDDLE", horizontalAlignment: "CENTER", wrapStrategy: "WRAP"
      } },
      fields: "userEnteredFormat"
    } },
    ...[0, 6].map(i => ({
      repeatCell: {
        range: { sheetId, startRowIndex: 1, startColumnIndex: i, endColumnIndex: i + 1 },
        cell: { userEnteredFormat: { numberFormat: { type: "DATE", pattern: "dd.mm.yyyy" } } },
        fields: "userEnteredFormat.numberFormat"
      }
    }))
  ];
}

const rowKey = (id: number, label: string) => `${id}:${label}`;

// Index the live tabs every time. Users can sort the sheets and the legacy row numbers belong to a different file.
export function planManagerUpdates(sheets: ManagerSheets, entries: ManagerEntry[]): Request[] {
  const requests: Request[] = [];
  const existing = new Map<string, { tab: ManagerTab; index: number }>();
  const next = { "Татьяна": 1, "Филипп": 1 };
  for (const tab of MANAGER_TABS) {
    const { id, rows } = sheets[tab];
    if (!rows.length) {
      requests.push(...initializeManagerTab(id));
      continue;
    }
    if (!MANAGER_HEADERS.every((label, i) => rows[0][i] === label)) {
      throw new Error(`Unexpected KPI header on ${tab}`);
    }
    next[tab] = rows.length;
    for (let index = 1; index < rows.length; index++) {
      const row = rows[index];
      if (!row[5] || !row[2]) continue;
      const key = rowKey(Number(row[5]), String(row[2]));
      if (existing.has(key)) throw new Error(`Duplicate KPI row ${key}`);
      existing.set(key, { tab, index });
    }
  }

  const seen = new Set<string>();
  for (const { dealId, stage, manager, row } of entries) {
    const label = KPI_STAGE_META[stage].label;
    const key = rowKey(dealId, label);
    if (seen.has(key)) throw new Error(`Duplicate input KPI ${key}`);
    seen.add(key);
    const previous = existing.get(key);
    if (!manager || !row) {
      // Keep cancellation history and the payment mark. Never create a new cancelled row.
      if (previous && sheets[previous.tab].rows[previous.index][3] !== 0) {
        requests.push(writeCells(sheets[previous.tab].id, previous.index, [0], 3));
      }
      continue;
    }
    if (row.dealId !== dealId || row.stage !== stage || row.kpiLabel !== label || !Number.isFinite(row.amount)) {
      throw new Error(`Inconsistent KPI row ${key}`);
    }
    const sheet = sheets[manager];
    const index = previous?.tab === manager ? previous.index : next[manager]++;
    if (previous && previous.tab !== manager) {
      // Move the entire row, including manual marks, in the same atomic batch as the correction.
      requests.push({ cutPaste: {
        source: { sheetId: sheets[previous.tab].id, startRowIndex: previous.index, endRowIndex: previous.index + 1,
          startColumnIndex: 0, endColumnIndex: 8 },
        destination: { sheetId: sheet.id, rowIndex: index, columnIndex: 0 }, pasteType: "PASTE_NORMAL"
      } });
    }
    const values: Cell[] = [dateNumber(row.date), row.leadName, label, row.amount, row.link, dealId];
    if (row.installDate) values.push(dateNumber(row.installDate));
    if (values.some((value, i) => sheet.rows[index]?.[i] !== value)) {
      requests.push(writeCells(sheet.id, index, values));
      if (sheet.rows[index]?.[4] !== row.link) {
        requests.push({ repeatCell: {
          range: { sheetId: sheet.id, startRowIndex: index, endRowIndex: index + 1, startColumnIndex: 4, endColumnIndex: 5 },
          cell: { userEnteredFormat: { textFormat: { link: { uri: row.link } } } },
          fields: "userEnteredFormat.textFormat.link"
        } });
      }
    }
  }
  for (const tab of MANAGER_TABS) {
    const { id, capacity } = sheets[tab];
    if (next[tab] > capacity) {
      requests.unshift({ appendDimension: { sheetId: id, dimension: "ROWS", length: next[tab] - capacity + 100 } });
    }
  }
  return requests;
}

export async function readManagerSheets(spreadsheetId: string, signal?: AbortSignal) {
  const { client, env } = getSheetsClient();
  if (!spreadsheetId || spreadsheetId === env.GOOGLE_SHEETS_SPREADSHEET_ID) {
    throw new Error("Expected a separate spreadsheet for manager KPI");
  }
  const api = client.spreadsheets;
  const [meta, values] = await Promise.all([
    api.get({ spreadsheetId, fields: "sheets(properties(sheetId,title,gridProperties(rowCount)),conditionalFormats)" }, { signal }),
    api.values.batchGet({
      spreadsheetId, ranges: MANAGER_TABS.map(tab => `'${tab}'!A:H`), valueRenderOption: "FORMULA"
    }, { signal })
  ]);
  const sheets = {} as ManagerSheets;
  for (const [i, tab] of MANAGER_TABS.entries()) {
    const sheet = meta.data.sheets?.find(sheet => sheet.properties?.title === tab);
    const props = sheet?.properties;
    const grid = values.data.valueRanges?.[i];
    if (props?.sheetId == null || !props.gridProperties?.rowCount || !grid) throw new Error(`Missing KPI tab ${tab}`);
    sheets[tab] = {
      id: props.sheetId, capacity: props.gridProperties.rowCount, rows: grid.values ?? [], rules: sheet?.conditionalFormats
    };
  }
  return { api, sheets };
}

export async function syncManagerEntries(spreadsheetId: string, entries: ManagerEntry[], dryRun = false) {
  const { api, sheets } = await readManagerSheets(spreadsheetId);
  const requests = planManagerUpdates(sheets, entries);
  if (!dryRun && requests.length) {
    await api.batchUpdate({ spreadsheetId, requestBody: { requests } });
  }
  return requests.length;
}
