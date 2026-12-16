import type { sheets_v4 } from "googleapis";
import { AMOCRM_ACCOUNT_BASE_URL, KPI_STAGE_META } from "@/lib/constants/amocrm";
import { INSTALLATION_MANAGERS, INSTALLATION_STAGES, monthTitle, type Installation } from "@/lib/domain/installations";

type Request = sheets_v4.Schema$Request;
type Cell = sheets_v4.Schema$CellData;
type Format = sheets_v4.Schema$CellFormat;
type Value = number | string | null;
export type InstallationTab = { id: number; month: string; capacity: number; rows: Value[][] };
const stages = INSTALLATION_STAGES.map(key => KPI_STAGE_META[key].label);
const [tatiana, philipp] = INSTALLATION_MANAGERS;
const top = ["Дата создания", "Дата монтажа", "Название", "Последний статус", "ID сделки",
  tatiana, "", "", philipp, "", "", "Перенос"];
const bottom = ["", "", "", "", "", ...stages, ...stages];
const widths = [78, 78, 245, 145, 90, 74, 74, 74, 74, 74, 74, 148];
const rgb = (red: number, green: number, blue: number) => ({ red: red / 255, green: green / 255, blue: blue / 255 });
const pale = rgb(190, 190, 190);
const border = { style: "SOLID", color: rgb(0, 0, 0) };
const table: Format = {
  verticalAlignment: "MIDDLE", horizontalAlignment: "CENTER", wrapStrategy: "CLIP",
  borders: { top: border, right: border, bottom: border, left: border }
};

function cell(value: Value, format: Format = {}): Cell {
  return {
    userEnteredFormat: { ...table, ...format },
    userEnteredValue: value == null || value === "" ? undefined :
      typeof value === "number" ? { numberValue: value } : { stringValue: value }
  };
}

function write(sheetId: number, rowIndex: number, rows: Cell[][]): Request {
  return { updateCells: {
    start: { sheetId, rowIndex, columnIndex: 0 }, fields: "userEnteredValue,userEnteredFormat",
    rows: rows.map(values => ({ values }))
  } };
}

function initialize(tab: InstallationTab): Request[] {
  const { id: sheetId, month, capacity } = tab;
  const header = [top, bottom].map(values => values.map(v => cell(v, { wrapStrategy: "WRAP" })));
  const merges = [...[0, 1, 2, 3, 4].map(i => [i, i + 1, 2]), [5, 8, 1], [8, 11, 1]];
  return [
    { addSheet: { properties: {
      sheetId, title: monthTitle(month),
      gridProperties: { rowCount: capacity, columnCount: widths.length, frozenRowCount: 2, frozenColumnCount: 2 }
    } } },
    write(sheetId, 0, header),
    ...merges.map(([startColumnIndex, endColumnIndex, endRowIndex]) => ({ mergeCells: {
      range: { sheetId, startRowIndex: 0, endRowIndex, startColumnIndex, endColumnIndex }, mergeType: "MERGE_ALL"
    } })),
    ...widths.map((pixelSize, i) => ({ updateDimensionProperties: {
      range: { sheetId, dimension: "COLUMNS", startIndex: i, endIndex: i + 1 },
      properties: { pixelSize, hiddenByUser: i === 11 }, fields: "pixelSize,hiddenByUser"
    } }))
  ];
}

function formatRow(values: Value[]): Cell[] {
  const link = `${AMOCRM_ACCOUNT_BASE_URL}/leads/detail/${values[4]}`;
  return values.map((value, i) => {
    if (i < 2) return cell(value, { numberFormat: { type: "DATE", pattern: "dd.mm.yy" } });
    if (i === 2) return cell(value, { horizontalAlignment: "LEFT", wrapStrategy: "WRAP" });
    if (i === 3) return cell(value, {
      horizontalAlignment: "LEFT",
      backgroundColor: value === "Получено" ? rgb(182, 215, 168) : value === "Сверка" ? rgb(217, 234, 211) : rgb(255, 255, 255)
    });
    if (i === 4) return cell(value, { textFormat: { link: { uri: link } } });
    return cell(value);
  });
}

function markMoved(tab: InstallationTab, index: number, destination: string): Request[] {
  const sheetId = tab.id;
  return [
    { repeatCell: {
      range: { sheetId, startRowIndex: index, endRowIndex: index + 1, startColumnIndex: 0, endColumnIndex: 11 },
      cell: { userEnteredFormat: { textFormat: { foregroundColorStyle: { rgbColor: pale } } } },
      fields: "userEnteredFormat.textFormat.foregroundColorStyle"
    } },
    { updateCells: {
      start: { sheetId, rowIndex: index, columnIndex: 11 }, fields: "userEnteredValue",
      rows: [{ values: [{ userEnteredValue: { stringValue: destination } }] }]
    } }
  ];
}

function checkHeader(tab: InstallationTab) {
  for (const [i, expected] of [top, bottom].entries()) {
    if (!expected.every((v, j) => (tab.rows[i]?.[j] ?? "") === v)) {
      throw new Error(`Unexpected installation header on ${monthTitle(tab.month)}`);
    }
  }
}

export function planInstallations(
  tabs: InstallationTab[], entries: Installation[], months: string[], usedSheetIds: number[], withdrawn: number[] = [],
  excluded: ReadonlySet<number> = new Set()
) {
  const requests: Request[] = [];
  const byMonth = new Map(tabs.map(tab => [tab.month, tab]));
  const positions = new Map<string, Map<number, number>>();
  const next = new Map<string, number>();
  const created: string[] = [];
  let added = 0, updated = 0, moved = 0, removed = 0;
  for (const tab of tabs) {
    checkHeader(tab);
    const indices = new Map<number, number>();
    for (let i = 2; i < tab.rows.length; i++) {
      const row = tab.rows[i];
      if (!row[4]) continue;
      const id = Number(row[4]);
      if (!Number.isSafeInteger(id) || id <= 0 || indices.has(id)) throw new Error("Ambiguous installation ID");
      indices.set(id, i);
    }
    positions.set(tab.month, indices);
    next.set(tab.month, tab.rows.length);
  }
  const used = new Set(usedSheetIds);
  for (const month of [...new Set([...months, ...entries.map(e => e.month)])].sort()) {
    if (byMonth.has(month)) continue;
    let id = 1000000 + Number(month.replace("-", ""));
    while (used.has(id)) id++;
    used.add(id);
    const tab = { id, month, capacity: 1000, rows: [] };
    requests.push(...initialize(tab));
    byMonth.set(month, tab);
    next.set(month, 2);
    created.push(monthTitle(month));
  }

  const sorted = [...entries].sort((a, b) => a.planned - b.planned ||
    a.created - b.created || a.id - b.id);
  const seen = new Set<number>();
  for (const entry of sorted) {
    if (seen.has(entry.id)) throw new Error("Duplicate installation input");
    seen.add(entry.id);
    const target = byMonth.get(entry.month)!;
    const existing = positions.get(entry.month)?.get(entry.id);
    const index = existing ?? next.get(entry.month)!;
    if (existing == null) next.set(entry.month, index + 1);
    const values = [entry.created, entry.planned, entry.name, entry.status, String(entry.id), ...entry.amounts, null];
    if (existing == null || values.some((v, i) => (target.rows[index]?.[i] ?? "") !== (v ?? ""))) {
      if (index >= target.capacity) {
        requests.push({ appendDimension: { sheetId: target.id, dimension: "ROWS", length: 100 } });
        target.capacity += 100;
      }
      requests.push(write(target.id, index, [formatRow(values)]));
      if (existing == null) added++;
      else updated++;
    }
    // Preserve the original date and figures in prior months. A return to a
    // previously used month restores that same row and its normal text format.
    for (const tab of tabs) {
      if (tab.month === entry.month) continue;
      const previous = positions.get(tab.month)?.get(entry.id);
      if (previous == null || tab.rows[previous][11]) continue;
      requests.push(...markMoved(tab, previous, monthTitle(entry.month)));
      moved++;
    }
  }
  // Ordinary cancellations preserve transfer history. Owner exclusions apply
  // to every month, including previously transferred snapshots.
  for (const id of new Set([...withdrawn, ...excluded])) {
    if (seen.has(id)) continue;
    for (const tab of tabs) {
      const index = positions.get(tab.month)?.get(id);
      if (index == null || (tab.rows[index][11] && !excluded.has(id))) continue;
      requests.push({ updateCells: {
        range: { sheetId: tab.id, startRowIndex: index, endRowIndex: index + 1, startColumnIndex: 0, endColumnIndex: 12 },
        fields: "userEnteredValue,userEnteredFormat"
      } });
      removed++;
    }
  }
  return { requests, created, added, updated, moved, removed };
}
