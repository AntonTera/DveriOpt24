import type { sheets_v4 } from "googleapis";
import { KPI_STAGE_META, KPI_STAGE_ORDER } from "@/lib/constants/amocrm";
import { MANAGER_HEADERS, MANAGER_TABS, type ManagerSheets } from "@/lib/google/manager-kpi";

// A formula displays the same "+" as a manual mark, but FORMULA reads let us
// retract only our own values. A manual "+" or any other user input is retained.
const AUTO_MARK = '="+"';
const GREEN_WHEN_MARKED = '=$H2="+"';
const labels = new Set(KPI_STAGE_ORDER.map(stage => KPI_STAGE_META[stage].label));

function dealId(row: readonly unknown[]) {
  const id = Number(row[5]);
  return Number.isSafeInteger(id) && id > 0 && labels.has(String(row[2])) ? id : null;
}

export function managerDealIds(sheets: ManagerSheets) {
  const ids = new Set<number>();
  for (const tab of MANAGER_TABS) {
    for (const row of sheets[tab].rows.slice(1)) {
      const id = dealId(row);
      if (id) ids.add(id);
    }
  }
  return ids;
}

function paymentFormat(sheetId: number): sheets_v4.Schema$ConditionalFormatRule {
  return {
    ranges: [{ sheetId, startRowIndex: 1, startColumnIndex: 0, endColumnIndex: 8 }],
    booleanRule: {
      condition: { type: "CUSTOM_FORMULA", values: [{ userEnteredValue: GREEN_WHEN_MARKED }] },
      format: { backgroundColor: { red: 217 / 255, green: 234 / 255, blue: 211 / 255 } }
    }
  };
}

export function planManagerPayments(sheets: ManagerSheets, status: ReadonlyMap<number, boolean>) {
  const requests: sheets_v4.Schema$Request[] = [];
  let marked = 0;
  let cleared = 0;
  for (const tab of MANAGER_TABS) {
    const { id: sheetId, capacity, rows, rules = [] } = sheets[tab];
    if (!rows.length) continue;
    if (!MANAGER_HEADERS.every((title, i) => rows[0][i] === title)) throw new Error(`Unexpected KPI header on ${tab}`);
    const ruleIndex = rules.findIndex(rule =>
      rule.booleanRule?.condition?.type === "CUSTOM_FORMULA" &&
      rule.booleanRule.condition.values?.[0]?.userEnteredValue === GREEN_WHEN_MARKED
    );
    const rule = paymentFormat(sheetId);
    if (ruleIndex < 0) {
      requests.push({ addConditionalFormatRule: { rule, index: 0 } });
    } else {
      // Moving a KPI to another tab can split the range in Google Sheets.
      const ranges = rules[ruleIndex].ranges ?? [];
      const [range] = ranges;
      // The API may resolve the open-ended A2:H range to the current grid size.
      if (ranges.length !== 1 || range.startRowIndex !== 1 || (range.endRowIndex ?? capacity) !== capacity ||
          (range.startColumnIndex ?? 0) !== 0 || range.endColumnIndex !== 8) {
        requests.push({ updateConditionalFormatRule: { sheetId, index: ruleIndex, rule } });
      }
    }

    for (let rowIndex = 1; rowIndex < rows.length; rowIndex++) {
      const row = rows[rowIndex];
      const id = dealId(row);
      const paid = id && status.get(id);
      const mark = row[7] ?? "";
      if (paid == null || (paid ? mark !== "" : mark !== AUTO_MARK)) continue;
      requests.push({ updateCells: {
        start: { sheetId, rowIndex, columnIndex: 7 },
        fields: paid ? "userEnteredValue,userEnteredFormat.horizontalAlignment" : "userEnteredValue",
        rows: [{ values: [paid ? {
          userEnteredValue: { formulaValue: AUTO_MARK }, userEnteredFormat: { horizontalAlignment: "CENTER" }
        } : {}] }]
      } });
      if (paid) marked++;
      else cleared++;
    }
  }
  return { requests, marked, cleared };
}
