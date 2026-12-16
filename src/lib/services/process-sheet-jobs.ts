import { findSheetRowByDealAndKpi, appendSheetRow, updateSheetRow } from "@/lib/google/sheets";
import { syncManagerEntries } from "@/lib/google/manager-kpi";
import {
  markSheetJobFailed,
  markSheetJobProcessed,
  updateDealStateSheetPointer
} from "@/lib/repositories";
import { SheetJobRecord } from "@/lib/types";
import { sleep } from "@/lib/utils/sleep";
import { excludedDealIds } from "@/lib/amocrm/exclusions";

export async function processSheetJob(job: SheetJobRecord) {
  // A retry can outlive the assignment that created the job.
  if ((await excludedDealIds([job.deal_id])).has(job.deal_id)) {
    await markSheetJobProcessed(job.id);
    return;
  }
  if (job.sheet_name === "manager_kpi") {
    const spreadsheetId = process.env.GOOGLE_MANAGER_KPI_SPREADSHEET_ID?.trim();
    if (!spreadsheetId || job.payload.manager === undefined) throw new Error("Missing manager KPI destination");
    const { manager, stage, row } = job.payload;
    await syncManagerEntries(spreadsheetId, [{ dealId: job.deal_id, stage, manager, row }]);
    await markSheetJobProcessed(job.id);
    return;
  }

  // Rows may have moved or been cleared since this job was queued.
  let finalRowIndex = await findSheetRowByDealAndKpi(job.sheet_name, job.deal_id, job.payload.row.kpiLabel);
  if (finalRowIndex) {
    await updateSheetRow(job.sheet_name, finalRowIndex, job.payload.row);
  } else {
    finalRowIndex = await appendSheetRow(job.sheet_name, job.payload.row);
  }

  await updateDealStateSheetPointer(
    job.deal_id,
    job.sheet_name === "KP new" ? "kp_rows" : "zp_rows",
    job.payload.stage,
    {
      rowIndex: finalRowIndex,
      payload: job.payload.row
    }
  );

  await markSheetJobProcessed(job.id);
}

export async function safelyProcessSheetJob(job: SheetJobRecord) {
  try {
    await processSheetJob(job);
    await sleep(300);
  } catch (error) {
    await markSheetJobFailed(
      job.id,
      job.attempts,
      error instanceof Error ? error.message : "Unknown sheet processing error"
    );
  }
}
