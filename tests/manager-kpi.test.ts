import { describe, expect, it } from "vitest";
import { MANAGER_HEADERS, planManagerUpdates, type ManagerEntry } from "@/lib/google/manager-kpi";
import type { SheetRowPayload } from "@/lib/types";

const sample: SheetRowPayload = {
  stage: "measure", kpiLabel: "Замер", date: "11.12.2026", time: "15:00", amount: 800, dealId: 42,
  link: "https://dveriopt24.amocrm.ru/leads/detail/42", leadName: "=1+2", installDate: null
};
const measure: ManagerEntry = { dealId: 42, stage: "measure", manager: "Татьяна", row: sample };
const install: ManagerEntry = {
  dealId: 42, stage: "install", manager: "Филипп",
  row: { ...sample, date: "12.12.2026", installDate: "12.12.2026", stage: "install", kpiLabel: "Монтаж" }
};
const saved = [46367, sample.leadName, "Замер", 800, sample.link, 42, "ручная дата", "Да"];
type Rows = (string | number)[][];
function sheets(tatiana: Rows = [], philipp: Rows = []) {
  return {
    Татьяна: { id: 1, capacity: 1000, rows: [MANAGER_HEADERS, ...tatiana] },
    Филипп: { id: 2, capacity: 1000, rows: [MANAGER_HEADERS, ...philipp] }
  };
}

describe("manager KPI spreadsheet", () => {
  it("initializes only blank tabs, freezes the header and formats numeric dates", () => {
    const grid = sheets();
    grid.Татьяна.rows = [];
    const changes = planManagerUpdates(grid, []);
    expect(changes[0].updateCells?.rows?.[0].values?.map(c => c.userEnteredValue?.stringValue)).toEqual(MANAGER_HEADERS);
    expect(changes[1].updateSheetProperties?.properties).toMatchObject({ sheetId: 1, gridProperties: { frozenRowCount: 1 } });
    expect(changes.filter(c => c.repeatCell?.cell?.userEnteredFormat?.numberFormat?.type === "DATE")).toHaveLength(2);
  });

  it("writes each stage to its manager and keeps deal names as literal strings", () => {
    const requests = planManagerUpdates(sheets(), [measure, install]);
    expect(requests[1].repeatCell?.cell?.userEnteredFormat?.textFormat?.link?.uri).toBe(sample.link);
    const changes = requests.filter(r => r.updateCells);
    expect(changes.map(r => r.updateCells?.start?.sheetId)).toEqual([1, 2]);
    const [first, second] = changes.map(c => c.updateCells?.rows?.[0].values?.map(v => v.userEnteredValue));
    expect(first?.[1]).toEqual({ stringValue: "=1+2" });
    expect(first).toHaveLength(6);
    expect(second).toHaveLength(7);
    expect(second?.[6]).toEqual(second?.[0]);
    expect(second?.[5]).toEqual({ numberValue: 42 });
  });

  it("is idempotent and finds rows again after sorting without touching manual columns", () => {
    const grid = sheets([[], saved]);
    expect(planManagerUpdates(grid, [measure])).toEqual([]);
    const changes = planManagerUpdates(grid, [{ ...measure, row: { ...sample, amount: 900 } }]);
    expect(changes[0].updateCells?.start?.rowIndex).toBe(2);
    expect(changes[0].updateCells?.rows?.[0].values).toHaveLength(6);
  });

  it("moves a corrected assignment with the existing payment mark", () => {
    const changes = planManagerUpdates(sheets([saved]), [{ ...measure, manager: "Филипп" }]);
    expect(changes).toHaveLength(3);
    expect(changes[0].cutPaste).toMatchObject({
      source: { sheetId: 1, startColumnIndex: 0, endColumnIndex: 8 },
      destination: { sheetId: 2, rowIndex: 1 }
    });
  });

  it("sets only D to zero for a cancelled KPI without appending phantom cancellations", () => {
    const cancellation = { ...measure, manager: null, row: null };
    expect(planManagerUpdates(sheets(), [cancellation])).toEqual([]);
    const changes = planManagerUpdates(sheets([saved]), [cancellation]);
    expect(changes).toHaveLength(1);
    expect(changes[0].updateCells).toMatchObject({
      start: { sheetId: 1, columnIndex: 3, rowIndex: 1 },
      rows: [{ values: [{ userEnteredValue: { numberValue: 0 } }] }]
    });
  });

  it("grows a full sheet before writing and refuses mismatched headers or ambiguous keys", () => {
    const grid = sheets();
    grid.Татьяна.capacity = 1;
    expect(planManagerUpdates(grid, [measure])[0].appendDimension).toMatchObject({ sheetId: 1 });
    grid.Татьяна.rows = [["Другая таблица"]];
    expect(() => planManagerUpdates(grid, [measure])).toThrow("header");
    expect(() => planManagerUpdates(sheets([saved], [saved]), [measure])).toThrow("Duplicate");
    expect(() => planManagerUpdates(sheets(), [measure, measure])).toThrow("Duplicate");
  });
});
