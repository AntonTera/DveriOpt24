import { amoFetch } from "@/lib/amocrm/client";
import { MAIN_PIPELINE_ID, MANAGER_PAYMENT_STATUS_IDS } from "@/lib/constants/amocrm";
import { isExcludedResponsibleUser } from "@/lib/domain/amocrm-kpi";
import { readManagerSheets } from "@/lib/google/manager-kpi";
import { managerDealIds, planManagerPayments } from "@/lib/google/manager-payments";

type Lead = { id: number; status_id: number; pipeline_id: number; responsible_user_id: number; is_deleted?: boolean };

async function leadsById(ids: number[], signal: AbortSignal, deleted = false): Promise<Lead[]> {
  const query = new URLSearchParams({ limit: "250" });
  if (deleted) query.set("with", "only_deleted");
  for (const id of ids) query.append("filter[id][]", String(id));
  const response = await amoFetch(`/api/v4/leads?${query}`, { signal });
  if (response.status === 204) return [];
  const { _embedded } = await response.json() as { _embedded?: { leads?: Lead[] } };
  return (_embedded?.leads ?? []).filter(lead => ids.includes(lead.id));
}

// Always include just-processed deals. Rotate older rows to recover missed
// notifications and detect deletions without scanning all CRM history each minute.
export function paymentBatch(ids: Set<number>, priority: number[], minute: number) {
  const size = 75;
  if (ids.size <= size) return [...ids];
  const start = minute % Math.ceil(ids.size / size) * size;
  const batch = [...ids].sort((a, b) => a - b).slice(start, start + size);
  return [...new Set([...priority.filter(id => ids.has(id)), ...batch])];
}

async function paymentStatus(ids: number[], signal: AbortSignal) {
  const result = new Map<number, boolean>();
  if (!ids.length) return result;
  for (const lead of await leadsById(ids, signal)) {
    if (!Number.isSafeInteger(lead.status_id) || !Number.isSafeInteger(lead.pipeline_id)) continue;
    result.set(lead.id, !isExcludedResponsibleUser(lead.responsible_user_id) &&
      lead.pipeline_id === MAIN_PIPELINE_ID && MANAGER_PAYMENT_STATUS_IDS.has(lead.status_id));
  }
  // An absent lead may also indicate a temporary permission issue. Only
  // retract the mark of a missing lead after confirming its deletion.
  const missing = ids.filter(id => !result.has(id));
  if (missing.length) {
    for (const lead of await leadsById(missing, signal, true)) {
      if (lead.is_deleted) result.set(lead.id, false);
    }
  }
  return result;
}

export async function syncManagerPayments(spreadsheetId: string, priority: number[], budgetMs: number, dryRun = false) {
  const signal = AbortSignal.timeout(budgetMs);
  const { sheets } = await readManagerSheets(spreadsheetId, signal);
  const ids = paymentBatch(managerDealIds(sheets), priority, Math.floor(Date.now() / 60000));
  const status = await paymentStatus(ids, signal);
  const initial = planManagerPayments(sheets, status);
  if (dryRun || !initial.requests.length) {
    return { checked: status.size, marked: initial.marked, cleared: initial.cleared, requests: initial.requests.length };
  }
  // Re-index after the CRM request, in case the tabs were sorted or edited.
  const latest = await readManagerSheets(spreadsheetId, signal);
  const { requests, marked, cleared } = planManagerPayments(latest.sheets, status);
  if (requests.length) {
    await latest.api.batchUpdate({ spreadsheetId, requestBody: { requests } }, { signal, retry: false });
  }
  return { checked: status.size, marked, cleared, requests: requests.length };
}
