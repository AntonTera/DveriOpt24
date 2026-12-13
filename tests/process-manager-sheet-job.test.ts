import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { syncManagerEntries } from "@/lib/google/manager-kpi";
import { markSheetJobFailed, markSheetJobProcessed, updateDealStateSheetPointer } from "@/lib/repositories";
import { safelyProcessSheetJob } from "@/lib/services/process-sheet-jobs";
import type { SheetJobRecord } from "@/lib/types";

vi.mock("@/lib/google/manager-kpi", () => ({ syncManagerEntries: vi.fn() }));
vi.mock("@/lib/google/sheets", () => ({}));
vi.mock("@/lib/utils/sleep", () => ({ sleep: vi.fn() }));
vi.mock("@/lib/repositories", () => ({
  markSheetJobFailed: vi.fn(), markSheetJobProcessed: vi.fn(), updateDealStateSheetPointer: vi.fn()
}));

const job: SheetJobRecord = {
  id: "job", deal_id: 42, sheet_name: "manager_kpi", job_type: "upsert", row_key: "42:manager_kpi:work",
  payload: {
    manager: "Татьяна", stage: "work", rowIndex: null,
    row: {
      stage: "work", date: "01.12.2026", time: "15:31", kpiLabel: "В работу",
      leadName: "Example", amount: 100, link: "https://dveriopt24.amocrm.ru/leads/detail/42", dealId: 42, installDate: null
    }
  },
  status: "processing", attempts: 1, next_run_at: null, last_error: null
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("GOOGLE_MANAGER_KPI_SPREADSHEET_ID", "separate");
});
afterEach(() => vi.unstubAllEnvs());

it("acknowledges idempotent writes without replacing the pointers of the original sheets", async () => {
  vi.mocked(syncManagerEntries).mockResolvedValueOnce(0);
  await safelyProcessSheetJob(job);
  expect(syncManagerEntries).toHaveBeenCalledWith("separate", [
    { manager: "Татьяна", stage: "work", dealId: 42, row: job.payload.row }
  ]);
  expect(markSheetJobProcessed).toHaveBeenCalledWith("job");
  expect(updateDealStateSheetPointer).not.toHaveBeenCalled();
  expect(markSheetJobFailed).not.toHaveBeenCalled();
});

it("retries manager writes independently of the original spreadsheet", async () => {
  vi.mocked(syncManagerEntries).mockRejectedValueOnce(new Error("quota"));
  await safelyProcessSheetJob(job);
  expect(markSheetJobFailed).toHaveBeenCalledWith("job", 1, "quota");
  expect(markSheetJobProcessed).not.toHaveBeenCalled();
  expect(updateDealStateSheetPointer).not.toHaveBeenCalled();
});

it("does not fall back to the original spreadsheet if the destination is disabled", async () => {
  vi.stubEnv("GOOGLE_MANAGER_KPI_SPREADSHEET_ID", "");
  await safelyProcessSheetJob(job);
  expect(markSheetJobFailed).toHaveBeenCalledWith("job", 1, "Missing manager KPI destination");
  expect(syncManagerEntries).not.toHaveBeenCalled();
});
