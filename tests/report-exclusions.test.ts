import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reportBatch, syncReportExclusions } from "@/lib/services/report-exclusions";

const mocks = vi.hoisted(() => ({ amo: vi.fn(), read: vi.fn(), clear: vi.fn(), forget: vi.fn() }));
vi.mock("@/lib/amocrm/client", () => ({ amoFetch: mocks.amo }));
vi.mock("@/lib/repositories", () => ({ forgetReportRows: mocks.forget }));
vi.mock("@/lib/google/sheets", () => ({
  getSheetsClient: () => ({
    env: { GOOGLE_SHEETS_SPREADSHEET_ID: "main", GOOGLE_SHEETS_KP_TAB: "KP new", GOOGLE_SHEETS_ZP_TAB: "ЗП new" },
    client: { spreadsheets: { values: { batchGet: mocks.read, batchClear: mocks.clear } } }
  })
}));

const grid = (...tabs: number[][]) => ({
  data: { valueRanges: tabs.map(ids => ({ values: [["ID сделки"], ...ids.map(id => [id])] })) }
});
const main = grid([42, 14, 42], [42, 12], [42, 42]);
const managers = grid([14, 42], [42, 12]);
const amo = () => Response.json({ _embedded: { leads: [
  { id: 42, responsible_user_id: 8445565 }, { id: 14, responsible_user_id: 7268314 },
  { id: 12, responsible_user_id: 8445565, is_deleted: true }, { id: 99, responsible_user_id: 8445565 }
] } });
beforeEach(() => {
  vi.stubEnv("GOOGLE_MANAGER_AUDIT_FROM", "2026-12-01");
  vi.stubEnv("GOOGLE_MANAGER_KPI_SPREADSHEET_ID", "managers");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

it("rechecks positions, clears the full audit pair and both pay sheets, then does nothing on replay", async () => {
  mocks.read.mockResolvedValueOnce(main).mockResolvedValueOnce(managers)
    .mockResolvedValueOnce(grid([14, 42, 42], [12, 42], [42, 42]))
    .mockResolvedValueOnce(grid([42, 14], [12, 42]))
    .mockResolvedValueOnce(grid([14], [12], [])).mockResolvedValueOnce(grid([14], [12]));
  mocks.amo.mockResolvedValueOnce(amo()).mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect(await syncReportExclusions([42], 10000)).toEqual({ checked: 3, excluded: 1, removed: 7 });
  expect(mocks.forget).toHaveBeenCalledWith([42]);
  expect(mocks.clear.mock.calls.map(([r]) => [r.spreadsheetId, r.requestBody.ranges])).toEqual([
    ["main", ["'KP new'!A3:G3", "'KP new'!A4:G4", "'ЗП new'!A3:H3",
      "'Изменение менеджера KPI'!A2:K2", "'Изменение менеджера KPI'!A3:K3"]],
    ["managers", ["'Татьяна'!A2:H2", "'Филипп'!A3:H3"]]
  ]);
  expect(mocks.clear.mock.calls[0][1].retry).toBe(false);
  expect(await syncReportExclusions([], 10000)).toMatchObject({ removed: 0 });
  expect(mocks.clear).toHaveBeenCalledTimes(2);
});

it("never clears on a missing owner, an unknown column, a failed read or a preview", async () => {
  mocks.read.mockResolvedValueOnce(main).mockResolvedValueOnce(managers);
  mocks.amo.mockResolvedValueOnce(Response.json({ _embedded: { leads: [{ id: 42 }] } }));
  expect(await syncReportExclusions([], 10000)).toMatchObject({ removed: 0 });
  mocks.read.mockResolvedValueOnce({ data: { valueRanges: [{ values: [["Other"], [42]] }] } }).mockResolvedValueOnce(managers);
  await expect(syncReportExclusions([], 10000)).rejects.toThrow("Unexpected ID");
  mocks.read.mockResolvedValueOnce(main).mockResolvedValueOnce(managers);
  mocks.amo.mockRejectedValueOnce(new Error("network"));
  await expect(syncReportExclusions([], 10000)).rejects.toThrow("network");
  mocks.read.mockResolvedValueOnce(main).mockResolvedValueOnce(managers).mockResolvedValueOnce(main).mockResolvedValueOnce(managers);
  mocks.amo.mockResolvedValueOnce(amo());
  expect(await syncReportExclusions([], 10000, true)).toMatchObject({ removed: 7 });
  expect(mocks.clear).not.toHaveBeenCalled();
  expect(mocks.forget).not.toHaveBeenCalled();
});

it("always includes webhook deals and cycles through history without webhooks", () => {
  const ids = new Set(Array.from({ length: 143 }, (_, i) => i + 1));
  const batches = [0, 1, 2].map(m => reportBatch(ids, [143, 900], m));
  expect(new Set(batches.flat())).toEqual(ids);
  expect(batches.every(b => b.length <= 61 && b.includes(143))).toBe(true);
});
