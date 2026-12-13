import type { sheets_v4 } from "googleapis";
import { AMOCRM_ACCOUNT_BASE_URL, KPI_STAGE_META } from "@/lib/constants/amocrm";
import type { ManagerAuditEntry } from "@/lib/domain/manager-audit";
import { getSheetsClient } from "@/lib/google/sheets";

export const AUDIT_TAB = "Изменение менеджера KPI";
export const AUDIT_HEADERS = [
  "Дата и время (МСК)", "Запись", "Менеджер KPI", "KPI", "Дата KPI", "Сумма KPI, ₽",
  "Кто изменил", "ID сделки", "Название сделки", "Ссылка", "ID события"
];
const sides = ["Было", "Стало"];
const widths = [167, 80, 126, 100, 106, 105, 139, 94, 290, 90, 225];
const secondsPerDay = 86400;
const moscowEpoch = 25569 + 3 / 24;
const serial = (time: number) => time / secondsPerDay + moscowEpoch;
type Cell = sheets_v4.Schema$CellData;
type Format = sheets_v4.Schema$CellFormat;
type Request = sheets_v4.Schema$Request;

export function auditIndex(rows: (string | number)[][]) {
  const events = new Map<string, Set<string>>();
  let latest = 0;
  if (rows.length && !AUDIT_HEADERS.every((title, i) => rows[0][i] === title)) {
    throw new Error("Unexpected manager audit header");
  }
  for (const row of rows.slice(1)) {
    const id = String(row[10] ?? "");
    if (!id) continue;
    const side = String(row[1]);
    const seen = events.get(id) ?? new Set<string>();
    if (!sides.includes(side) || seen.has(side)) throw new Error("Invalid manager audit pair");
    seen.add(side);
    events.set(id, seen);
    if (typeof row[0] === "number") {
      latest = Math.max(latest, Math.round((row[0] - moscowEpoch) * secondsPerDay));
    }
  }
  if ([...events.values()].some(set => set.size !== 2)) throw new Error("Incomplete manager audit pair");
  return { ids: new Set(events.keys()), latest, empty: !rows.length };
}

function cell(value: string | number | null, format: Format): Cell {
  return {
    userEnteredValue: value == null ? undefined :
      typeof value === "number" ? { numberValue: value } : { stringValue: value },
    userEnteredFormat: { verticalAlignment: "MIDDLE", ...format }
  };
}

export function auditRows(entry: ManagerAuditEntry): sheets_v4.Schema$RowData[] {
  const link = `${AMOCRM_ACCOUNT_BASE_URL}/leads/detail/${entry.dealId}`;
  return sides.map((side, i) => {
    const { date, amount } = entry.snapshots[i];
    const backgroundColor = i === 0 ? { red: 1, green: 0.96, blue: 0.90 } : { red: 0.9, green: 0.98, blue: 0.94 };
    const foregroundColor = i === 0 ? { red: 0.55, green: 0.28, blue: 0.05 } : { red: 0.03, green: 0.37, blue: 0.26 };
    const label: Format = { backgroundColor, textFormat: { bold: true, foregroundColor } };
    const base: Format = { wrapStrategy: "CLIP" };
    if (i === 1) base.borders = { bottom: { style: "SOLID", color: { red: 0.72, green: 0.79, blue: 0.84 } } };
    return { values: [
      cell(serial(entry.changedAt), { ...base, numberFormat: { type: "DATE_TIME", pattern: "dd.mm.yyyy hh:mm:ss" } }),
      cell(side, { ...base, ...label, horizontalAlignment: "CENTER" }),
      cell(i === 0 ? entry.before : entry.after, { ...base, ...label }),
      cell(KPI_STAGE_META[entry.stage].label, base),
      cell(date == null ? null : Math.floor(serial(date)), { ...base, numberFormat: { type: "DATE", pattern: "dd.mm.yyyy" } }),
      cell(amount, { ...base, numberFormat: { type: "NUMBER", pattern: "#,##0" } }),
      cell(entry.editor, base),
      cell(entry.dealId, { ...base, numberFormat: { type: "NUMBER", pattern: "0" } }),
      cell(entry.leadName, base),
      cell("Открыть", { ...base, horizontalAlignment: "CENTER", textFormat: { link: { uri: link } } }),
      cell(entry.id, base)
    ] };
  });
}

function setup(sheetId: number): Request[] {
  return [
    { updateSheetProperties: {
      properties: { sheetId, gridProperties: { frozenRowCount: 1 } }, fields: "gridProperties.frozenRowCount"
    } },
    ...widths.map((pixelSize, i) => ({
      updateDimensionProperties: {
        range: { sheetId, dimension: "COLUMNS", startIndex: i, endIndex: i + 1 },
        properties: { pixelSize, hiddenByUser: i === 10 }, fields: "pixelSize,hiddenByUser"
      }
    })),
    { updateDimensionProperties: {
      range: { sheetId, dimension: "ROWS", startIndex: 0, endIndex: 1 },
      properties: { pixelSize: 36 }, fields: "pixelSize"
    } }
  ];
}

export function auditRequests(sheetId: number, index: ReturnType<typeof auditIndex>, entries: ManagerAuditEntry[]) {
  const requests: Request[] = index.empty ? setup(sheetId) : [];
  const rows: sheets_v4.Schema$RowData[] = [];
  if (index.empty) {
    rows.push({ values: AUDIT_HEADERS.map(name => cell(name, {
      backgroundColor: { red: 0.12, green: 0.22, blue: 0.32 },
      horizontalAlignment: "CENTER", wrapStrategy: "WRAP",
      textFormat: { bold: true, foregroundColor: { red: 1, green: 1, blue: 1 } }
    })) });
  }
  const seen = new Set(index.ids);
  for (const entry of entries) {
    if (seen.has(entry.id)) continue;
    rows.push(...auditRows(entry));
    seen.add(entry.id);
  }
  // One append for all complete pairs, with the event ID stored on both sides.
  if (rows.length) requests.push({ appendCells: { sheetId, rows, fields: "userEnteredValue,userEnteredFormat" } });
  return { requests, added: seen.size - index.ids.size };
}

export function managerAuditSheet(signal: AbortSignal) {
  const { client, env } = getSheetsClient();
  const api = client.spreadsheets;
  const spreadsheetId = env.GOOGLE_SHEETS_SPREADSHEET_ID;
  const range = `'${AUDIT_TAB}'!A:K`;
  async function read() {
    const result = await api.values.get({ spreadsheetId, range, valueRenderOption: "UNFORMATTED_VALUE" }, { signal });
    return auditIndex(result.data.values ?? []);
  }
  async function append(entries: ManagerAuditEntry[]) {
    const meta = await api.get({ spreadsheetId, fields: "sheets(properties(title,sheetId))" }, { signal });
    const id = meta.data.sheets?.find(sheet => sheet.properties?.title === AUDIT_TAB)?.properties?.sheetId;
    if (id == null) throw new Error("Missing manager audit sheet");
    const { requests, added } = auditRequests(id, await read(), entries);
    if (requests.length) {
      // If the response is lost, the next cron re-reads the IDs before retrying.
      await api.batchUpdate({ spreadsheetId, requestBody: { requests } }, { signal, retry: false });
    }
    return added;
  }
  return { read, append };
}
