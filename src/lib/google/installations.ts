import type { sheets_v4 } from "googleapis";
import { AMOCRM_ACCOUNT_BASE_URL, AMO_STATUS, KPI_STAGE_META } from "@/lib/constants/amocrm";
import {
  INSTALLATION_MANAGERS, INSTALLATION_STAGES, INSTALLATION_STATUS_LABELS, monthTitle, type Installation
} from "@/lib/domain/installations";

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
const bonusLabel = "Сумма бонусов";
const manualLabel = "Сумма проверенных бонусов (к выдаче)";
const headerRows = 4;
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

// The workbook uses Russian formula separators. Only the live row has an
// empty transfer marker. Open ranges include the first deal and future rows.
function bonusFormula(column: string) {
  const statuses = [AMO_STATUS.SALARY_RECONCILED, AMO_STATUS.COMMISSION_RECEIVED];
  return "=" + statuses.map(id =>
    `SUMIFS(${column}$5:${column};$D$5:$D;"${INSTALLATION_STATUS_LABELS[id]}";$L$5:$L;"";$E$5:$E;"<>")`
  ).join("+");
}

function headerRequests(sheetId: number): Request[] {
  const yellow = rgb(255, 217, 102);
  const number: Format = { numberFormat: { type: "NUMBER", pattern: "#,##0" } };
  const header = [top, bottom, ["", "", bonusLabel], ["", "", manualLabel]].map(row =>
    widths.map((_, i) => cell(row[i] ?? "", { wrapStrategy: "WRAP" })));
  for (const [i, column] of [..."FGHIJK"].entries()) {
    header[2][5 + i] = { ...cell(null, number), userEnteredValue: { formulaValue: bonusFormula(column) } };
    header[3][5 + i] = cell(null, { ...number, backgroundColor: yellow });
  }
  for (const [start, first, last] of [[5, "F", "H"], [8, "I", "K"]] as const) {
    header[0][start] = cell(top[start], { textFormat: { bold: true } });
    header[0][start + 1] = {
      ...cell(null, number), note: "Сумма бонусов за сделки на сверке и с полученной комиссией",
      userEnteredValue: { formulaValue: `=SUM(${first}3:${last}3)` }
    };
    // Keep the template's manual payout row independent of the white totals.
    header[0][start + 2] = {
      ...cell(null, { ...number, textFormat: { bold: true }, backgroundColor: yellow }), note: "К выдаче",
      userEnteredValue: { formulaValue: `=SUM(${first}4:${last}4)` }
    };
  }
  const merges = [[0, 4, 0, 1], [0, 4, 1, 2], [0, 2, 2, 3], [0, 2, 3, 4], [0, 2, 4, 5],
    [2, 3, 2, 5], [3, 4, 2, 5]];
  return [
    { updateCells: {
      start: { sheetId, rowIndex: 0, columnIndex: 0 }, fields: "userEnteredValue,userEnteredFormat,note",
      rows: header.map(values => ({ values }))
    } },
    ...merges.map(([startRowIndex, endRowIndex, startColumnIndex, endColumnIndex]) => ({ mergeCells: {
      range: { sheetId, startRowIndex, endRowIndex, startColumnIndex, endColumnIndex }, mergeType: "MERGE_ALL"
    } })),
    { updateDimensionProperties: {
      range: { sheetId, dimension: "ROWS", startIndex: 0, endIndex: headerRows },
      properties: { pixelSize: 24 }, fields: "pixelSize"
    } }
  ];
}

function initialize(tab: InstallationTab): Request[] {
  const { id: sheetId, month, capacity } = tab;
  return [
    { addSheet: { properties: {
      sheetId, title: monthTitle(month), index: 0,
      gridProperties: { rowCount: capacity, columnCount: widths.length, frozenRowCount: headerRows, frozenColumnCount: 2 }
    } } },
    ...headerRequests(sheetId),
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

export function installationHeaderRows(tab: InstallationTab) {
  const hasTotals = tab.rows[2]?.[2] === bonusLabel && !tab.rows[2]?.[4] && !tab.rows[3]?.[4];
  const valid = [top, bottom].every((row, i) => row.every((v, j) =>
    (hasTotals && i === 0 && [6, 7, 9, 10].includes(j)) || (tab.rows[i]?.[j] ?? "") === v));
  if (!valid || (hasTotals && tab.rows[3]?.[2] !== manualLabel)) {
    throw new Error(`Unexpected installation header on ${monthTitle(tab.month)}`);
  }
  return hasTotals ? headerRows : 2;
}

function upgradeHeader(tab: InstallationTab, requests: Request[]): InstallationTab {
  if (installationHeaderRows(tab) === headerRows) return tab;
  const sheetId = tab.id;
  // Insert before the first deal. Keep existing dates, links, formats and
  // transfer markers in place relative to one another in this same batch.
  requests.push(
    { unmergeCells: { range: { sheetId, startRowIndex: 0, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 11 } } },
    { insertDimension: { range: { sheetId, dimension: "ROWS", startIndex: 2, endIndex: headerRows } } },
    { updateSheetProperties: {
      properties: { sheetId, gridProperties: { frozenRowCount: headerRows } }, fields: "gridProperties.frozenRowCount"
    } },
    ...headerRequests(sheetId)
  );
  const rows = tab.rows.slice();
  rows.splice(2, 0, [], []);
  return { ...tab, rows, capacity: tab.capacity + 2 };
}

export function planInstallations(
  existingTabs: InstallationTab[], entries: Installation[], months: string[], usedSheetIds: number[], withdrawn: number[] = [],
  excluded: ReadonlySet<number> = new Set()
) {
  const requests: Request[] = [];
  const tabs = existingTabs.map(tab => upgradeHeader(tab, requests));
  const byMonth = new Map(tabs.map(tab => [tab.month, tab]));
  const positions = new Map<string, Map<number, number>>();
  const next = new Map<string, number>();
  const created: string[] = [];
  let added = 0, updated = 0, moved = 0, removed = 0;
  for (const tab of tabs) {
    const indices = new Map<number, number>();
    for (let i = headerRows; i < tab.rows.length; i++) {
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
    next.set(month, headerRows);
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
