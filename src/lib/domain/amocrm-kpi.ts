import {
  AMO_KPI_MANAGER_NAME_BY_USER_ID,
  AMO_KPI_SUPPORTED_STATUS_IDS,
  AMO_STATUS,
  EXCLUDED_RESPONSIBLE_USER_ID,
  KPI_LAST_ENTRY_FROM,
  KPI_STAGE_META,
  KPI_STAGE_ORDER,
  MAIN_PIPELINE_ID,
  OBJECT_TYPE_RULES,
  getStatusSort
} from "@/lib/constants/amocrm";
import { AmoLeadSnapshot, KpiStage, StoredDealState } from "@/lib/types";

export interface AmoHistoryEvent {
  id: string;
  type: string;
  created_at: number;
  created_by?: number;
  entity_id?: number;
  entity_type?: string;
  value_before: Array<{ lead_status?: { id: number; pipeline_id: number }; responsible_user?: { id: number } }>;
  value_after: Array<{ lead_status?: { id: number; pipeline_id: number }; responsible_user?: { id: number };
    custom_field_value?: { field_id: number; text?: string; is_masked?: boolean } }>;
}

export function managerChangeStage(event: AmoHistoryEvent) {
  // The integration writes KPI fields with created_by=0. Ignore its own updates.
  if (!event.created_by) return undefined;
  return KPI_STAGE_ORDER.find(stage => event.type ===
    `custom_field_${KPI_STAGE_META[stage].fieldIds.manager}_value_changed`);
}

export function shouldHandleAmoKpiStatus(statusId: number | null): statusId is number {
  return statusId !== null && AMO_KPI_SUPPORTED_STATUS_IDS.has(statusId);
}

export function isExcludedResponsibleUser(userId: number | null): boolean {
  return userId === EXCLUDED_RESPONSIBLE_USER_ID;
}

export function resolveManagerNameByUserId(userId: number | null): string | null {
  return userId ? AMO_KPI_MANAGER_NAME_BY_USER_ID[userId] ?? null : null;
}

export function missingKpiHistoryStages(lead: AmoLeadSnapshot, state: StoredDealState | null): KpiStage[] {
  if (state?.is_frozen || lead.statusId === AMO_STATUS.REFUSED) return [];
  const rule = lead.objectType ? OBJECT_TYPE_RULES[lead.objectType] : undefined;
  return KPI_STAGE_ORDER.filter((stage) => {
    const atCaptureStage = lead.statusId === KPI_STAGE_META[stage].reachedStatusId;
    if ((!rule?.[stage] && !atCaptureStage) || getStatusSort(lead.statusId) < KPI_STAGE_META[stage].reachedSort) return false;
    const previous = state?.active_kpis[stage];
    const captured = lead.kpiFields?.[stage];
    const row = state?.kp_rows[stage]?.payload ?? state?.zp_rows[stage]?.payload;
    return !previous && (!captured?.date || !captured.manager || (Boolean(rule?.[stage]) && !row));
  });
}

export function resolveLeadStageHistory(
  lead: AmoLeadSnapshot, events: AmoHistoryEvent[], authorNames: Record<number, string> = {}
): NonNullable<AmoLeadSnapshot["stageHistory"]> {
  const sorted = [...events].sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
  const creation = sorted.find((event) => event.type === "lead_added");
  const firstTransition = sorted.find((event) => event.type === "lead_status_changed");
  // amoCRM does not include the initial stage in lead_added.
  const initialStatus = firstTransition
    ? firstTransition.value_before[0]?.lead_status
    : { id: lead.statusId, pipeline_id: lead.pipelineId };
  const responsibilityChanges = sorted.filter((e) => e.type === "entity_responsible_changed");
  const history: NonNullable<AmoLeadSnapshot["stageHistory"]> = {};

  for (const event of sorted) {
    const editedStage = managerChangeStage(event);
    if (editedStage) {
      const capture = history[editedStage];
      const field = event.value_after[0]?.custom_field_value;
      const name = field?.text?.trim();
      if (capture?.entryId && field?.field_id === KPI_STAGE_META[editedStage].fieldIds.manager &&
          !field.is_masked && name) capture.manager = name;
      continue;
    }
    if (event !== creation && event.type !== "lead_status_changed") continue;
    const after = event === creation ? initialStatus : event.value_after[0]?.lead_status;
    const before = event === creation ? undefined : event.value_before[0]?.lead_status;
    if (!after || after.pipeline_id !== MAIN_PIPELINE_ID || after.id === AMO_STATUS.REFUSED) continue;
    // Creation, legacy transitions and system actions have no new human attribution.
    const nextAssignment = responsibilityChanges.find((e) =>
      e.created_at > event.created_at || (e.created_at === event.created_at && e.id > event.id)
    );
    const userId = nextAssignment?.value_before[0]?.responsible_user?.id ?? lead.responsibleUserId;
    const newTransition = event !== creation && event.created_at >= KPI_LAST_ENTRY_FROM;
    const manager = newTransition && event.created_by
      ? resolveManagerNameByUserId(event.created_by) ?? authorNames[event.created_by]
      : resolveManagerNameByUserId(userId);
    if (!manager) continue;
    for (const stage of KPI_STAGE_ORDER) {
      const { reachedStatusId, reachedSort: threshold } = KPI_STAGE_META[stage];
      const beforeSort = before?.pipeline_id === MAIN_PIPELINE_ID ? getStatusSort(before.id) : 0;
      const occurredAt = new Date(event.created_at * 1000).toISOString();
      if (newTransition && after.id === reachedStatusId &&
          (before?.id !== after.id || before.pipeline_id !== MAIN_PIPELINE_ID)) {
        history[stage] = { occurredAt, manager, entryId: event.id };
      } else if (!history[stage] && beforeSort < threshold && getStatusSort(after.id) >= threshold) {
        // A skipped stage can supply a missing KPI, never overwrite a real visit.
        history[stage] = { occurredAt, manager };
      }
    }
  }
  return history;
}
