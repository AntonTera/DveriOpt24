import type { sheets_v4 } from "googleapis";
import { AMOCRM_ACCOUNT_BASE_URL, AMO_STATUS, KPI_STAGE_META } from "@/lib/constants/amocrm";
import {
  INSTALLATION_MANAGERS, INSTALLATION_STAGES, INSTALLATION_STATUS_LABELS, monthTitle, type Installation
} from "@/lib/domain/installations";

type Request = sheets_v4.Schema$Request;
type Cell = sheets_v4.Schema$CellData;
type Format = sheets_v4.Schema$CellFormat;
type Value = number | string | null;
export type InstallationTab = {
  id: number; month: string; capacity: number; rows: Value[][];
  rules?: sheets_v4.Schema$ConditionalFormatRule[];
};
const stages = INSTALLATION_STAGES.map(key => KPI_STAGE_META[key].label);
const [tatiana, philipp] = INSTALLATION_MANAGERS;
const top = ["№", "Дата создания", "Дата монтажа", "Название", "Последний статус", "ID сделки",
  tatiana, "", "", philipp, "", "", "Перенос"];
const bottom = ["", "", "", "", "", "", ...stages, ...stages];
const bonusLabel = "Сумма бонусов";
const payoutLabel = "Сумма проверенных бонусов (к выдаче)";
const headerRows = 4;
const idColumn = 5;
const transferColumn = 12;
const widths = [36, 78, 78, 245, 145, 90, 74, 74, 74, 74, 74, 74, 148];
const rgb = (red: number, green: number, blue: number) => ({ red: red / 255, green: green / 255, blue: blue / 255 });
const pale = rgb(190, 190, 190);
const yellow = rgb(255, 217, 102);
const payoutStatuses = [INSTALLATION_STATUS_LABELS[AMO_STATUS.SALARY_RECONCILED],
  INSTALLATION_STATUS_LABELS[AMO_STATUS.COMMISSION_RECEIVED],
  "Сверка проведена", "Комиссия получена", "Успешно реализовано"];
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

function write(sheetId: number, rowIndex: number, rows: Cell[][], columnIndex = 0): Request {
  return { updateCells: {
    start: { sheetId, rowIndex, columnIndex }, fields: "userEnteredValue,userEnteredFormat",
    rows: rows.map(values => ({ values }))
  } };
}

// The workbook uses Russian formula separators. Only the live row has an
// empty transfer marker. Open ranges include the first deal and future rows.
function bonusFormula(column: string, payout: boolean) {
  const criteria = `${column}$5:${column};$M$5:$M;"";$F$5:$F;"<>"`;
  if (!payout) return `=SUMIFS(${criteria})`;
  return "=" + payoutStatuses.map(label => `SUMIFS(${criteria};$E$5:$E;"${label}")`).join("+");
}

function highlightPayouts(tab: InstallationTab, requests: Request[]) {
  const row = headerRows + 1;
  const statuses = payoutStatuses.map(label => `$E${row}="${label}"`).join(";");
  const formula = `=AND($F${row}<>"";$M${row}="";OR(${statuses}))`;
  const rule: sheets_v4.Schema$ConditionalFormatRule = {
    ranges: [{ sheetId: tab.id, startRowIndex: headerRows, startColumnIndex: 0, endColumnIndex: transferColumn }],
    booleanRule: {
      condition: { type: "CUSTOM_FORMULA", values: [{ userEnteredValue: formula }] },
      format: { backgroundColor: yellow }
    }
  };
  const rules = tab.rules ?? [];
  const index = rules.findIndex(r => r.booleanRule?.condition?.type === "CUSTOM_FORMULA" &&
    r.booleanRule.condition.values?.[0]?.userEnteredValue === formula);
  if (index < 0) {
    requests.push({ addConditionalFormatRule: { rule, index: 0 } });
    return;
  }
  const ranges = rules[index].ranges ?? [];
  const [range] = ranges;
  if (ranges.length !== 1 || range.startRowIndex !== headerRows || (range.startColumnIndex ?? 0) !== 0 ||
      range.endColumnIndex !== transferColumn || (range.endRowIndex ?? tab.capacity) !== tab.capacity) {
    requests.push({ updateConditionalFormatRule: { sheetId: tab.id, index, rule } });
  }
}

function headerRequests(sheetId: number, totalsOnly = false): Request[] {
  const number: Format = { numberFormat: { type: "NUMBER", pattern: "#,##0" } };
  const header = [top, bottom, ["", "", "", payoutLabel], ["", "", "", bonusLabel]].map(row =>
    widths.map((_, i) => cell(row[i] ?? "", { wrapStrategy: "WRAP" })));
  for (const [i, column] of [..."GHIJKL"].entries()) {
    header[2][6 + i] = {
      ...cell(null, { ...number, backgroundColor: yellow }), userEnteredValue: { formulaValue: bonusFormula(column, true) }
    };
    header[3][6 + i] = { ...cell(null, number), userEnteredValue: { formulaValue: bonusFormula(column, false) } };
  }
  for (const [start, first, last] of [[6, "G", "I"], [9, "J", "L"]] as const) {
    header[0][start] = cell(top[start], { textFormat: { bold: true } });
    header[0][start + 1] = {
      ...cell(null, { ...number, textFormat: { bold: true } }), note: "Сумма бонусов",
      userEnteredValue: { formulaValue: `=SUM(${first}4:${last}4)` }
    };
    header[0][start + 2] = {
      ...cell(null, { ...number, textFormat: { bold: true }, backgroundColor: yellow }), note: "К выдаче (прошла сверка)",
      userEnteredValue: { formulaValue: `=SUM(${first}3:${last}3)` }
    };
  }
  if (totalsOnly) {
    // The numbered workbook already has the desired merges and column widths.
    return [
      write(sheetId, 0, [header[0].slice(7, 9)], 7),
      write(sheetId, 0, [header[0].slice(10, 12)], 10),
      write(sheetId, 2, header.slice(2).map(row => row.slice(3, 4)), 3),
      write(sheetId, 2, header.slice(2).map(row => row.slice(6, 12)), 6)
    ];
  }
  const merges = [[0, 4, 0, 1], [0, 4, 1, 2], [0, 4, 2, 3], [0, 2, 3, 4], [0, 2, 4, 5], [0, 2, 5, 6],
    [2, 3, 3, 6], [3, 4, 3, 6]];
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
      gridProperties: { rowCount: capacity, columnCount: widths.length, frozenRowCount: headerRows, frozenColumnCount: 3 }
    } } },
    ...headerRequests(sheetId),
    ...widths.map((pixelSize, i) => ({ updateDimensionProperties: {
      range: { sheetId, dimension: "COLUMNS", startIndex: i, endIndex: i + 1 },
      properties: { pixelSize, hiddenByUser: i === transferColumn }, fields: "pixelSize,hiddenByUser"
    } }))
  ];
}

function formatRow(values: Value[]): Cell[] {
  const link = `${AMOCRM_ACCOUNT_BASE_URL}/leads/detail/${values[4]}`;
  return values.map((value, i) => {
    if (i < 2) return cell(value, { numberFormat: { type: "DATE", pattern: "dd.mm.yy" } });
    if (i === 2) return cell(value, { horizontalAlignment: "LEFT", wrapStrategy: "WRAP" });
    if (i === 3) return cell(value, { horizontalAlignment: "LEFT" });
    if (i === 4) return cell(value, { textFormat: { link: { uri: link } } });
    return cell(value);
  });
}

function markMoved(tab: InstallationTab, index: number, destination: string): Request[] {
  const sheetId = tab.id;
  return [
    { repeatCell: {
      range: { sheetId, startRowIndex: index, endRowIndex: index + 1, startColumnIndex: 0, endColumnIndex: transferColumn },
      cell: { userEnteredFormat: { textFormat: { foregroundColorStyle: { rgbColor: pale } } } },
      fields: "userEnteredFormat.textFormat.foregroundColorStyle"
    } },
    { updateCells: {
      start: { sheetId, rowIndex: index, columnIndex: transferColumn }, fields: "userEnteredValue",
      rows: [{ values: [{ userEnteredValue: { stringValue: destination } }] }]
    } }
  ];
}

function layout(tab: InstallationTab) {
  const numbered = tab.rows[0]?.[0] === "№";
  const offset = numbered ? 0 : 1;
  const valid = [top, bottom].every((row, i) => row.slice(offset).every((v, j) =>
    (i === 0 && [7, 8, 10, 11].includes(j + offset)) || (tab.rows[i]?.[j] ?? "") === v));
  const labels = tab.rows.slice(2, 4).map(row => row[3 - offset]);
  const current = labels[0] === payoutLabel && labels[1] === bonusLabel;
  const previous = labels[0] === bonusLabel && labels[1] === payoutLabel;
  const totals = (current || previous) && !tab.rows[2]?.[idColumn - offset] && !tab.rows[3]?.[idColumn - offset];
  if (!valid || (!totals && (numbered || [6, 7, 9, 10].some(j => tab.rows[0][j] != null && tab.rows[0][j] !== "")))) {
    throw new Error(`Unexpected installation header on ${monthTitle(tab.month)}`);
  }
  return { numbered, current, offset, first: totals ? headerRows : 2 };
}

export function trackedInstallationIds(tab: InstallationTab) {
  const { offset, first } = layout(tab);
  return tab.rows.slice(first).map(row => Number(row[idColumn - offset])).filter(id => id > 0);
}

function upgradeHeader(tab: InstallationTab, requests: Request[]): InstallationTab {
  const { numbered, current, first } = layout(tab);
  const sheetId = tab.id;
  if (numbered) {
    if (!current) requests.push(...headerRequests(sheetId, true));
    return tab;
  }
  // Old sheets have A:L and either two or four header rows. Insert the
  // number column without rewriting any existing deal values or links.
  requests.push(
    { unmergeCells: { range: { sheetId, startRowIndex: 0, endRowIndex: first, startColumnIndex: 0, endColumnIndex: 12 } } },
    { insertDimension: { range: { sheetId, dimension: "COLUMNS", startIndex: 0, endIndex: 1 } } },
    { updateDimensionProperties: {
      range: { sheetId, dimension: "COLUMNS", startIndex: 0, endIndex: 1 },
      properties: { pixelSize: widths[0] }, fields: "pixelSize"
    } }
  );
  if (first === 2) requests.push({
    insertDimension: { range: { sheetId, dimension: "ROWS", startIndex: 2, endIndex: headerRows } }
  });
  requests.push(
    { updateSheetProperties: {
      properties: { sheetId, gridProperties: { frozenRowCount: headerRows, frozenColumnCount: 3 } },
      fields: "gridProperties.frozenRowCount,gridProperties.frozenColumnCount"
    } },
    ...headerRequests(sheetId)
  );
  const rows = tab.rows.map(row => [null, ...row]);
  if (first === 2) rows.splice(2, 0, [], []);
  return { ...tab, rows, capacity: tab.capacity + headerRows - first };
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
      if (!row[idColumn]) continue;
      const id = Number(row[idColumn]);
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
    positions.set(month, new Map());
    next.set(month, headerRows);
    created.push(monthTitle(month));
  }

  const sorted = [...entries].sort((a, b) => a.planned - b.planned ||
    a.created - b.created || a.id - b.id);
  const destinations = new Map<number, string>();
  for (const entry of sorted) {
    if (destinations.has(entry.id)) throw new Error("Duplicate installation input");
    destinations.set(entry.id, entry.month);
    const target = byMonth.get(entry.month)!;
    const existing = positions.get(entry.month)?.get(entry.id);
    const index = existing ?? next.get(entry.month)!;
    if (existing == null) {
      next.set(entry.month, index + 1);
      positions.get(entry.month)!.set(entry.id, index);
    }
    const values = [entry.created, entry.planned, entry.name, entry.status, String(entry.id), ...entry.amounts, null];
    if (existing == null || values.some((v, i) => (target.rows[index]?.[i + 1] ?? "") !== (v ?? ""))) {
      if (index >= target.capacity) {
        requests.push({ appendDimension: { sheetId: target.id, dimension: "ROWS", length: 100 } });
        target.capacity += 100;
      }
      requests.push(write(target.id, index, [formatRow(values)], 1));
      if (existing == null) added++;
      else updated++;
    }
    // Preserve the original date and figures in prior months. A return to a
    // previously used month restores that same row and its normal text format.
    for (const tab of tabs) {
      if (tab.month === entry.month) continue;
      const previous = positions.get(tab.month)?.get(entry.id);
      if (previous == null || tab.rows[previous][transferColumn]) continue;
      requests.push(...markMoved(tab, previous, monthTitle(entry.month)));
      moved++;
    }
  }
  // Ordinary cancellations preserve transfer history. Owner exclusions apply
  // to every month, including previously transferred snapshots.
  for (const id of new Set([...withdrawn, ...excluded])) {
    if (destinations.has(id)) continue;
    for (const tab of tabs) {
      const index = positions.get(tab.month)?.get(id);
      if (index == null || (tab.rows[index][transferColumn] && !excluded.has(id))) continue;
      requests.push({ updateCells: {
        range: { sheetId: tab.id, startRowIndex: index, endRowIndex: index + 1, startColumnIndex: 0, endColumnIndex: widths.length },
        fields: "userEnteredValue,userEnteredFormat"
      } });
      positions.get(tab.month)!.delete(id);
      removed++;
    }
  }
  // Numbers follow visible row order, including grey snapshots, even after
  // sorting or clearing a cancelled deal. The CRM ID remains the only key.
  for (const tab of byMonth.values()) {
    highlightPayouts(tab, requests);
    const ordered = [...positions.get(tab.month)!].sort((a, b) => a[1] - b[1]);
    for (const [i, [id, index]] of ordered.entries()) {
      const wasMoved = Boolean(tab.rows[index]?.[transferColumn]);
      const moved = destinations.has(id) ? destinations.get(id) !== tab.month : wasMoved;
      if (tab.rows[index]?.[0] !== i + 1 || (wasMoved && !moved)) {
        const format = moved ? { textFormat: { foregroundColorStyle: { rgbColor: pale } } } : {};
        requests.push(write(tab.id, index, [[cell(i + 1, format)]]));
      }
    }
  }
  return { requests, created, added, updated, moved, removed };
}
