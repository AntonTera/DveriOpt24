import { getServerEnv } from "@/lib/env";
import { logError } from "@/lib/log";
import {
  claimSheetJobs,
  claimWebhookEvents,
  cleanupSheetJobHistory,
  cleanupWebhookEventHistory
} from "@/lib/repositories";
import { safelyProcessSheetJob } from "@/lib/services/process-sheet-jobs";
import { safelyProcessWebhookEvent } from "@/lib/services/process-webhook-events";

function getRetentionCutoff(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

export async function processQueue() {
  const startedAt = Date.now();
  const env = getServerEnv();
  const webhookEvents = await claimWebhookEvents(10);
  for (const event of webhookEvents) {
    await safelyProcessWebhookEvent(event);
  }

  const sheetJobs = await claimSheetJobs(5);
  for (const job of sheetJobs) {
    await safelyProcessSheetJob(job);
  }

  const webhookCleanup = await cleanupWebhookEventHistory(
    getRetentionCutoff(env.WEBHOOK_EVENTS_RETENTION_DAYS),
    getRetentionCutoff(env.WEBHOOK_EVENTS_RETENTION_DAYS),
    env.WEBHOOK_EVENTS_CLEANUP_BATCH_SIZE,
    env.WEBHOOK_EVENTS_FAILED_CLEANUP_BATCH_SIZE
  );

  const sheetCleanup = await cleanupSheetJobHistory(
    getRetentionCutoff(env.SHEET_JOBS_RETENTION_DAYS),
    getRetentionCutoff(env.SHEET_JOBS_RETENTION_DAYS),
    env.SHEET_JOBS_CLEANUP_BATCH_SIZE,
    env.SHEET_JOBS_FAILED_CLEANUP_BATCH_SIZE
  );

  const routing = await runRouting(startedAt);
  const auditFrom = process.env.GOOGLE_MANAGER_AUDIT_FROM?.trim();
  const spreadsheetId = process.env.GOOGLE_MANAGER_KPI_SPREADSHEET_ID?.trim();
  const installationsFrom = process.env.GOOGLE_INSTALLATIONS_FROM?.trim();
  const recentDeals = [...webhookEvents.map(event => event.lead_id), ...sheetJobs.map(job => job.deal_id)];
  return {
    processedWebhookEvents: webhookEvents.length,
    processedSheetJobs: sheetJobs.length,
    cleanup: {
      webhookEvents: webhookCleanup,
      sheetJobs: sheetCleanup
    },
    ...routing,
    ...(auditFrom ? { managerAudit: await runManagerAudit(auditFrom, startedAt) } : {}),
    ...(spreadsheetId ? { managerPayments: await runManagerPayments(spreadsheetId, recentDeals, startedAt) } : {}),
    ...(installationsFrom ? { installations: await runInstallations(installationsFrom, recentDeals, startedAt) } : {}),
    reportExclusions: await runReportExclusions(recentDeals, startedAt)
  };
}

async function runReportExclusions(recentDeals: number[], startedAt: number) {
  const budgetMs = Math.min(12_000, 55_000 - (Date.now() - startedAt));
  if (budgetMs < 3_000) return { skipped: "cron_time_budget" };
  try {
    const { syncReportExclusions } = await import("@/lib/services/report-exclusions");
    return await syncReportExclusions(recentDeals, budgetMs);
  } catch (error) {
    logError("Report exclusion check failed", { error: error instanceof Error ? error.message : "Unknown error" });
    return { error: "report_exclusions_failed" };
  }
}

async function runRouting(startedAt: number) {
  if (process.env.CRM_ROUTING_ENABLED !== "true" && process.env.CRM_CLOSE_DATE_ENABLED !== "true") return {};

  const budgetMs = Math.min(20_000, 50_000 - (Date.now() - startedAt));
  if (budgetMs < 4_000) return { routing: { skipped: "cron_time_budget" } };
  try {
    const { processRoutingQueue } = await import("@/lib/routing/worker");
    return { routing: await processRoutingQueue(budgetMs) };
  } catch {
    logError("CRM routing queue failed", {});
    return { routing: { error: "routing_queue_failed" } };
  }
}

async function runManagerAudit(from: string, startedAt: number) {
  const budgetMs = Math.min(15_000, 55_000 - (Date.now() - startedAt));
  if (budgetMs < 3_000) return { skipped: "cron_time_budget" };
  try {
    const { syncManagerAudit } = await import("@/lib/services/manager-audit");
    return await syncManagerAudit(from, budgetMs);
  } catch (error) {
    logError("KPI manager audit failed", { error: error instanceof Error ? error.message : "Unknown error" });
    return { error: "manager_audit_failed" };
  }
}

async function runManagerPayments(spreadsheetId: string, recentDeals: number[], startedAt: number) {
  const budgetMs = Math.min(15_000, 55_000 - (Date.now() - startedAt));
  if (budgetMs < 3_000) return { skipped: "cron_time_budget" };
  try {
    const { syncManagerPayments } = await import("@/lib/services/manager-payments");
    return await syncManagerPayments(spreadsheetId, recentDeals, budgetMs);
  } catch (error) {
    logError("KPI manager payment marks failed", { error: error instanceof Error ? error.message : "Unknown error" });
    return { error: "manager_payments_failed" };
  }
}

async function runInstallations(from: string, recentDeals: number[], startedAt: number) {
  const budgetMs = Math.min(15_000, 55_000 - (Date.now() - startedAt));
  if (budgetMs < 3_000) return { skipped: "cron_time_budget" };
  try {
    const { syncInstallations } = await import("@/lib/services/installations");
    return await syncInstallations(from, recentDeals, budgetMs);
  } catch (error) {
    logError("Monthly installation sync failed", { error: error instanceof Error ? error.message : "Unknown error" });
    return { error: "installation_sync_failed" };
  }
}
