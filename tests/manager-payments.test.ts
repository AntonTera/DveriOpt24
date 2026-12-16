import { afterEach, describe, expect, it, vi } from "vitest";
import { AMO_STATUS, MAIN_PIPELINE_ID } from "@/lib/constants/amocrm";
import { MANAGER_HEADERS, type ManagerSheets } from "@/lib/google/manager-kpi";
import { managerDealIds, planManagerPayments } from "@/lib/google/manager-payments";
import { paymentBatch, syncManagerPayments } from "@/lib/services/manager-payments";

const mocks = vi.hoisted(() => ({ amo: vi.fn(), values: vi.fn(), meta: vi.fn(), write: vi.fn() }));
vi.mock("@/lib/amocrm/client", () => ({ amoFetch: mocks.amo }));
vi.mock("@/lib/google/sheets", () => ({
  getSheetsClient: () => ({
    env: { GOOGLE_SHEETS_SPREADSHEET_ID: "main" },
    client: { spreadsheets: { values: { batchGet: mocks.values }, get: mocks.meta, batchUpdate: mocks.write } }
  })
}));

const auto = '="+"';
const row = (id: number, mark = "", stage = "Замер") => [46357, "Дверь", stage, 0, "link", id, 46360, mark];
function grid(): ManagerSheets {
  return {
    Татьяна: { id: 0, capacity: 1000, rows: [MANAGER_HEADERS, row(5), row(7, auto), row(8, auto)] },
    Филипп: { id: 1, capacity: 1000, rows: [MANAGER_HEADERS, row(5, "", "Монтаж"), row(6, "", "В работу")] }
  };
}
function withRules(sheets: ManagerSheets) {
  const rules = planManagerPayments(sheets, new Map()).requests.map(r => r.addConditionalFormatRule!.rule!);
  sheets.Татьяна.rules = [rules[0]];
  sheets.Филипп.rules = [rules[1]];
  return sheets;
}
function mockRead(sheets: ManagerSheets) {
  const tabs = Object.entries(sheets);
  mocks.meta.mockResolvedValueOnce({ data: { sheets: tabs.map(([title, sheet]) => ({
    properties: { title, sheetId: sheet.id, gridProperties: { rowCount: 1000 } }, conditionalFormats: sheet.rules
  })) } });
  mocks.values.mockResolvedValueOnce({ data: { valueRanges: tabs.map(([, sheet]) => ({ values: sheet.rows })) } });
}
const lead = (id: number, status_id: number, pipeline_id = MAIN_PIPELINE_ID) => ({ id, status_id, pipeline_id });
const leads = (list: unknown[]) => Response.json({ _embedded: { leads: list } });
afterEach(() => vi.resetAllMocks());

describe("manager payment indicator", () => {
  it("uses a single dynamic light green rule on A2:H of both tabs with no duplicate rules", () => {
    const sheets = grid();
    const { requests } = planManagerPayments(sheets, new Map());
    expect(requests).toHaveLength(2);
    requests.forEach((request, sheetId) => {
      const rule = request.addConditionalFormatRule!.rule!;
      expect(rule.ranges).toEqual([{ sheetId, startRowIndex: 1, startColumnIndex: 0, endColumnIndex: 8 }]);
      expect(rule.booleanRule?.condition?.values?.[0].userEnteredValue).toBe('=$H2="+"');
      expect(rule.booleanRule?.format?.backgroundColor?.green).toBeGreaterThan(0.9);
    });
    expect(planManagerPayments(withRules(sheets), new Map()).requests).toEqual([]);
    sheets.Татьяна.rules![0].ranges![0].endRowIndex = sheets.Татьяна.capacity;
    expect(planManagerPayments(sheets, new Map()).requests).toEqual([]);
    sheets.Татьяна.capacity += 100;
    expect(planManagerPayments(sheets, new Map()).requests[0].updateConditionalFormatRule?.sheetId).toBe(0);
    sheets.Татьяна.rules![0].ranges![0].endRowIndex = 5;
    expect(planManagerPayments(sheets, new Map()).requests[0].updateConditionalFormatRule?.sheetId).toBe(0);
  });

  it("marks every KPI for the same lead across tabs and clears only confirmed reversals", () => {
    const sheets = withRules(grid());
    expect([...managerDealIds(sheets)]).toEqual([5, 7, 8, 6]);
    const statuses = new Map([[5, true], [6, false], [7, false]]);
    const { requests, marked, cleared } = planManagerPayments(sheets, statuses);
    expect([marked, cleared]).toEqual([2, 1]);
    expect(requests.map(r => r.updateCells!.start)).toEqual([
      { sheetId: 0, rowIndex: 1, columnIndex: 7 }, { sheetId: 0, rowIndex: 2, columnIndex: 7 },
      { sheetId: 1, rowIndex: 1, columnIndex: 7 }
    ]);
    expect(requests[0].updateCells!.rows![0].values![0].userEnteredValue?.formulaValue).toBe(auto);
    expect(requests[1].updateCells!.rows).toEqual([{ values: [{}] }]);
    sheets.Татьяна.rows[1][7] = sheets.Филипп.rows[1][7] = auto;
    sheets.Татьяна.rows[2][7] = "";
    expect(planManagerPayments(sheets, statuses).requests).toEqual([]);
  });

  it("preserves manual inputs and unknown statuses, skips unrelated rows and refuses a different header", () => {
    const sheets = withRules(grid());
    sheets.Татьяна.rows = [MANAGER_HEADERS, row(5, "Да"), row(6, "+"), row(5, "=A3"), row(9, auto), [], row(5, "", "Итого")];
    sheets.Филипп.rows = [];
    expect(planManagerPayments(sheets, new Map([[5, true], [6, false]])).requests).toEqual([]);
    sheets.Татьяна.rows[0] = ["unexpected"];
    expect(() => planManagerPayments(sheets, new Map())).toThrow("header");
  });

  it("checks recent deals immediately and covers all older rows with bounded requests", () => {
    const ids = new Set(Array.from({ length: 164 }, (_, i) => i + 1));
    const batches = [0, 1, 2].map(n => paymentBatch(ids, [163, 999], n));
    expect(new Set(batches.flat())).toEqual(ids);
    expect(batches.every(b => b.length <= 76 && b.includes(163))).toBe(true);
  });

  it("marks only commission waiting, reconciliation and success in the main pipeline", async () => {
    const sheets = withRules(grid());
    sheets.Татьяна.rows = [MANAGER_HEADERS, ...[1, 2, 3, 4, 5, 6, 7, 8].map(id => row(id))];
    sheets.Филипп.rows = [MANAGER_HEADERS];
    mockRead(sheets);
    mockRead(sheets);
    mocks.amo.mockResolvedValueOnce(leads([
      lead(1, AMO_STATUS.INSTALL), lead(2, AMO_STATUS.AWAITING_COMMISSION), lead(3, AMO_STATUS.SALARY_RECONCILED),
      lead(4, AMO_STATUS.COMMISSION_RECEIVED), lead(5, AMO_STATUS.REFUSED), lead(6, AMO_STATUS.MEASURE_COMPLETED),
      lead(7, AMO_STATUS.COMMISSION_RECEIVED, 123), { ...lead(8, AMO_STATUS.COMMISSION_RECEIVED), responsible_user_id: 8445565 }
    ]));
    expect(await syncManagerPayments("managers", [], 10000)).toEqual({ checked: 8, marked: 3, cleared: 0, requests: 3 });
    const [params, options] = mocks.write.mock.calls[0];
    expect(params.spreadsheetId).toBe("managers");
    expect(options.retry).toBe(false);
    expect(params.requestBody.requests.map((r: { updateCells: { start: { rowIndex: number } } }) => r.updateCells.start.rowIndex))
      .toEqual([2, 3, 4]);
  });

  it("clears automatic marks on both tabs at installation without changing KPI data or manual marks", async () => {
    const sheets = withRules(grid());
    sheets.Татьяна.rows = [MANAGER_HEADERS, row(5, auto), row(6, "+")];
    sheets.Филипп.rows = [MANAGER_HEADERS, row(5, auto, "Монтаж")];
    mockRead(sheets);
    mockRead(sheets);
    mocks.amo.mockResolvedValueOnce(leads([lead(5, AMO_STATUS.INSTALL), lead(6, AMO_STATUS.INSTALL)]));
    expect(await syncManagerPayments("managers", [], 10000)).toEqual({ checked: 2, marked: 0, cleared: 2, requests: 2 });
    expect(mocks.write.mock.calls[0][0].requestBody.requests).toEqual([0, 1].map(sheetId => ({
      updateCells: {
        start: { sheetId, rowIndex: 1, columnIndex: 7 }, fields: "userEnteredValue", rows: [{ values: [{}] }]
      }
    })));
  });

  it("requires a deletion confirmation and rechecks the row position and H before writing", async () => {
    mockRead(withRules(grid()));
    const sorted = withRules(grid());
    sorted.Татьяна.rows = [MANAGER_HEADERS, row(7, auto), row(8, auto), row(5, "вручную")];
    mockRead(sorted);
    mocks.amo.mockResolvedValueOnce(leads([lead(5, AMO_STATUS.AWAITING_COMMISSION), lead(6, AMO_STATUS.MEASURE)]))
      .mockResolvedValueOnce(leads([{ id: 7, is_deleted: true }]));
    expect(await syncManagerPayments("managers", [], 10000)).toEqual({ checked: 3, marked: 1, cleared: 1, requests: 2 });
    expect(mocks.amo.mock.calls[1][0]).toContain("only_deleted");
    expect(mocks.write.mock.calls[0][0].requestBody.requests).toMatchObject([
      { updateCells: { start: { sheetId: 0, rowIndex: 1 }, fields: "userEnteredValue" } },
      { updateCells: { start: { sheetId: 1, rowIndex: 1 } } }
    ]);
  });

  it("never edits the main workbook or treats an API failure as a negative payment status", async () => {
    await expect(syncManagerPayments("main", [], 10000)).rejects.toThrow("separate spreadsheet");
    mockRead(withRules(grid()));
    mocks.amo.mockRejectedValueOnce(new Error("network"));
    await expect(syncManagerPayments("managers", [], 10000)).rejects.toThrow("network");
    expect(mocks.write).not.toHaveBeenCalled();
  });
});
