import { amoFetch, AmoCrmResponseError } from "@/lib/amocrm/client";
import { KPI_FIELD_IDS, KPI_STAGE_ORDER, MAIN_PIPELINE_ID } from "@/lib/constants/amocrm";
import { isExcludedResponsibleUser, resolveManagerNameByUserId } from "@/lib/domain/amocrm-kpi";
import {
  auditSnapshots, fieldEventType, managerChanges, type FieldEvent, type ManagerAuditEntry
} from "@/lib/domain/manager-audit";
import { managerAuditSheet } from "@/lib/google/manager-audit";

async function fieldEvents(query: URLSearchParams, fields: number[], signal: AbortSignal) {
  query.set("filter[entity]", "lead");
  query.set("limit", "250");
  for (const id of fields) query.append("filter[type][]", fieldEventType(id));
  const result: FieldEvent[] = [];
  for (let page = 1; page <= 100; page++) {
    query.set("page", String(page));
    const response = await amoFetch(`/api/v4/events?${query}`, { signal });
    if (response.status === 204) return result;
    const data = await response.json() as { _embedded?: { events?: FieldEvent[] }; _links?: { next?: unknown } };
    result.push(...(data._embedded?.events ?? []));
    if (!data._links?.next) return result;
  }
  throw new Error("Too many KPI field history pages");
}

async function editorName(id: number, signal: AbortSignal) {
  if (!id) return "Автоматически";
  const known = resolveManagerNameByUserId(id);
  if (known) return known;
  try {
    const response = await amoFetch(`/api/v4/users/${id}`, { signal });
    if (response.status !== 204) {
      const user = await response.json() as { name?: string };
      if (user.name) return user.name;
    }
  } catch (error) {
    if (!(error instanceof AmoCrmResponseError && error.status === 404)) throw error;
  }
  return `Пользователь №${id}`;
}

async function dealName(id: number, signal: AbortSignal) {
  try {
    const response = await amoFetch(`/api/v4/leads/${id}`, { signal });
    if (response.status !== 204) {
      const lead = await response.json() as { name: string; pipeline_id: number; responsible_user_id: number };
      return lead.pipeline_id === MAIN_PIPELINE_ID && !isExcludedResponsibleUser(lead.responsible_user_id)
        ? lead.name : null;
    }
  } catch (error) {
    if (!(error instanceof AmoCrmResponseError && error.status === 404)) throw error;
  }
  return "Сделка недоступна";
}

// Read the field history independently of live KPI reconciliation: an integration
// write, a frozen deal or an old webhook can still contain a real manager change.
async function sync(from: string, signal: AbortSignal) {
  const start = Date.parse(`${from}T00:00:00+03:00`) / 1000;
  if (!Number.isFinite(start)) throw new Error("Invalid KPI audit start");
  const sheet = managerAuditSheet(signal);
  const index = await sheet.read();
  const until = Math.floor(Date.now() / 1000) - 5;
  const since = Math.max(start, Math.min(index.latest, until) - 86400);
  const query = new URLSearchParams({
    "filter[created_at][from]": String(since), "filter[created_at][to]": String(until)
  });
  const events = await fieldEvents(query, KPI_STAGE_ORDER.map(stage => KPI_FIELD_IDS[stage].manager), signal);
  const changes = managerChanges(events).filter(c => c.changedAt >= since && c.changedAt <= until && !index.ids.has(c.id));
  const entries: ManagerAuditEntry[] = [];
  const names = new Map<number, string | null>();
  const histories = new Map<number, FieldEvent[]>();
  const editors = new Map<number, string>();
  for (const change of changes) {
    const { dealId, editorId } = change;
    if (!names.has(dealId)) names.set(dealId, await dealName(dealId, signal));
    const leadName = names.get(dealId);
    if (leadName == null) continue;
    if (!histories.has(dealId)) {
      const fields = KPI_STAGE_ORDER.flatMap(stage => [KPI_FIELD_IDS[stage].date, KPI_FIELD_IDS[stage].money]);
      histories.set(dealId, await fieldEvents(new URLSearchParams({ "filter[entity_id]": String(dealId) }), fields, signal));
    }
    if (!editors.has(editorId)) editors.set(editorId, await editorName(editorId, signal));
    entries.push({
      ...change, leadName, editor: editors.get(editorId)!, snapshots: auditSnapshots(change, histories.get(dealId)!)
    });
    if (entries.length >= 5) break;
  }
  const added = entries.length || index.empty ? await sheet.append(entries) : 0;
  return { added };
}

let running: Promise<{ added: number }> | undefined;

export function syncManagerAudit(from: string, budgetMs: number) {
  if (!running) {
    running = sync(from, AbortSignal.timeout(budgetMs)).finally(() => { running = undefined; });
  }
  return running;
}
