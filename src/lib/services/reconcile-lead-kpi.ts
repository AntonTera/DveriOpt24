import {
  ALLOWED_RESPONSIBLE_USER_NAMES, AMO_STATUS, KPI_LAST_ENTRY_FROM, KPI_STAGE_META, KPI_STAGE_ORDER, MAIN_PIPELINE_ID
} from "@/lib/constants/amocrm";
import { fetchLead, fetchLeadKpiHistory, fetchUserName, fetchKpiInputChanges, patchLeadCustomFields } from "@/lib/amocrm/client";
import { isExcludedResponsibleUser, missingKpiHistoryStages, resolveManagerNameByUserId, shouldHandleAmoKpiStatus } from "@/lib/domain/amocrm-kpi";
import { buildManagerSheetJobs, buildSheetSyncJobs, deriveLeadKpiState } from "@/lib/domain/kpi";
import { enqueueSheetJobs, getDealState, markWebhookEventProcessed, upsertDealState } from "@/lib/repositories";
import { logInfo } from "@/lib/log";
import { JsonObject, KpiStage, WebhookEventRecord } from "@/lib/types";
import { isStaleWebhookEvent } from "@/lib/utils/webhook-events";

export async function reconcileLeadKpiEvent(event: WebhookEventRecord) {
  const previousState = await getDealState(event.lead_id);
  if (isStaleWebhookEvent(previousState, event.received_at)) {
    logInfo("Skipping stale KPI event", { dealId: event.lead_id, receivedAt: event.received_at });
    await markWebhookEventProcessed(event.id);
    return;
  }

  let editedManagers: KpiStage[] = [];
  if (event.event_type === "kpi_update") {
    const updatedAt = Number((event.raw_payload as JsonObject).updatedAt);
    const changed = !previousState?.is_frozen && Number.isSafeInteger(updatedAt) && updatedAt > 0
      ? await fetchKpiInputChanges(event.lead_id, updatedAt) : null;
    if (!changed || (!changed.budget && !changed.managers.length)) {
      await markWebhookEventProcessed(event.id);
      return;
    }
    editedManagers = changed.managers;
  }

  const lead = await fetchLead(event.lead_id);
  // The live lead may have advanced since this webhook was queued.
  if (lead.pipelineId !== MAIN_PIPELINE_ID || !shouldHandleAmoKpiStatus(lead.statusId) ||
      isExcludedResponsibleUser(lead.responsibleUserId) ||
      (event.event_type === "add" && lead.statusId === AMO_STATUS.NEW)) {
    logInfo("Skipping unsupported KPI lead", { dealId: lead.id, statusId: lead.statusId, pipelineId: lead.pipelineId });
    await markWebhookEventProcessed(event.id);
    return;
  }

  const managerName = resolveManagerNameByUserId(lead.responsibleUserId) ?? await fetchUserName(lead.responsibleUserId);
  const allowedManager = ALLOWED_RESPONSIBLE_USER_NAMES.has(managerName);
  if (!allowedManager && lead.statusId !== AMO_STATUS.REFUSED) {
    logInfo("Skipping KPI for unsupported responsible user", { dealId: lead.id, responsibleUserId: lead.responsibleUserId });
    await markWebhookEventProcessed(event.id);
    return;
  }

  // The deal can leave and return to the same stage within one worker tick.
  // Check its history even when all capture fields are already populated.
  const checkTransitions = !previousState?.is_frozen && lead.statusId !== AMO_STATUS.REFUSED &&
    Date.parse(event.received_at) >= KPI_LAST_ENTRY_FROM * 1000;
  if (checkTransitions || missingKpiHistoryStages(lead, previousState).length > 0) {
    lead.stageHistory = await fetchLeadKpiHistory(lead);
    if (checkTransitions && event.event_type === "status") {
      const item = (event.raw_payload as JsonObject)?.event as JsonObject | undefined;
      const changedAt = Number(item?.updated_at ?? item?.last_modified);
      const stage = KPI_STAGE_ORDER.find(key => KPI_STAGE_META[key].reachedStatusId === event.status_id);
      if (stage && changedAt >= KPI_LAST_ENTRY_FROM) {
        const visit = lead.stageHistory[stage];
        if (!visit?.entryId || Date.parse(visit.occurredAt) / 1000 < changedAt - 2) {
          throw new Error(`Waiting for amoCRM transition history for ${lead.id}`);
        }
      }
    }
  }
  const nextState = deriveLeadKpiState({ lead, previousState, processedAt: event.received_at, managerName });
  await patchLeadCustomFields(lead.id, nextState.amoFieldsPatch);

  const managerJobs = process.env.GOOGLE_MANAGER_KPI_SPREADSHEET_ID?.trim()
    ? buildManagerSheetJobs(
        lead, previousState, nextState,
        process.env.GOOGLE_MANAGER_KPI_FROM?.trim() || "2026-12-01", editedManagers
      )
    : [];
  if (allowedManager) {
    const jobs = buildSheetSyncJobs({ lead, previousState, nextState });
    await enqueueSheetJobs([...jobs, ...managerJobs]);
    // Sheet pointers describe confirmed writes, not jobs merely put in the queue.
    await upsertDealState({
      deal_id: lead.id,
      object_type: nextState.objectType,
      is_frozen: nextState.isFrozen,
      active_kpis: nextState.activeKpis,
      kp_rows: previousState?.kp_rows ?? {},
      zp_rows: previousState?.zp_rows ?? {},
      last_budget: lead.budget,
      last_status_id: lead.statusId,
      last_event_received_at: event.received_at,
      last_synced_at: new Date().toISOString()
    });
    logInfo("Reconciled lead KPI", {
      dealId: lead.id, statusId: lead.statusId, eventType: event.event_type,
      updatedFieldIds: nextState.amoFieldsPatch.map((m) => m.fieldId), sheetJobs: jobs.length + managerJobs.length
    });
  } else if (managerJobs.length) {
    await enqueueSheetJobs(managerJobs);
  }
  await markWebhookEventProcessed(event.id);
}
