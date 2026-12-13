import {
  AMOCRM_ACCOUNT_BASE_URL,
  KPI_FIELD_IDS,
  KPI_LAST_ENTRY_FROM,
  KPI_STAGE_ORDER,
  MAIN_PIPELINE_ID,
  TYPE_OBJECT_FIELD_ID
} from "@/lib/constants/amocrm";
import { getServerEnv } from "@/lib/env";
import { AmoLeadSnapshot, AmoFieldMutation } from "@/lib/types";
import { AmoHistoryEvent, managerChangeStage, resolveLeadStageHistory, resolveManagerNameByUserId } from "@/lib/domain/amocrm-kpi";
import { sleep } from "@/lib/utils/sleep";
import { displayDateToUnix, formatDisplayDate } from "@/lib/utils/datetime";

interface AmoLeadResponse {
  id: number;
  name: string;
  price?: number | null;
  updated_at?: number | null;
  pipeline_id: number;
  status_id: number;
  responsible_user_id: number | null;
  custom_fields_values?: Array<{
    field_id: number;
    values: Array<{
      value?: string | number;
      enum_id?: number;
    }>;
  }>;
}

function getAuthHeaders() {
  const env = getServerEnv();

  return {
    Authorization: `Bearer ${env.AMOCRM_LONG_LIVED_TOKEN}`,
    "Content-Type": "application/json"
  };
}

const RETRYABLE_AMOCRM_STATUS_CODES = new Set([408, 429, 502, 503, 504]);

let amoRequestQueue: Promise<void> = Promise.resolve();
let nextAllowedAmoRequestAt = 0;

export class AmoCrmResponseError extends Error {
  constructor(readonly status: number, body: string) {
    super(`amoCRM request failed (${status}): ${body}`);
  }
}

function getRetryDelayMs(attempt: number, retryAfterHeader: string | null) {
  const env = getServerEnv();

  if (retryAfterHeader) {
    const retryAfterSeconds = Number(retryAfterHeader);
    if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0) {
      return Math.min(env.AMOCRM_RETRY_MAX_DELAY_MS, retryAfterSeconds * 1000);
    }

    const retryAfterDate = Date.parse(retryAfterHeader);
    if (Number.isFinite(retryAfterDate)) {
      return Math.min(env.AMOCRM_RETRY_MAX_DELAY_MS, Math.max(0, retryAfterDate - Date.now()));
    }
  }

  return Math.min(
    env.AMOCRM_RETRY_MAX_DELAY_MS,
    env.AMOCRM_RETRY_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1)
  );
}

async function waitForAmoRateLimitSlot() {
  const env = getServerEnv();
  const waitMs = Math.max(0, nextAllowedAmoRequestAt - Date.now());

  if (waitMs > 0) {
    await sleep(waitMs);
  }

  nextAllowedAmoRequestAt = Date.now() + env.AMOCRM_MIN_REQUEST_INTERVAL_MS;
}

async function runAmoRequestWithRateLimit<T>(request: () => Promise<T>) {
  const scheduled = amoRequestQueue.then(async () => {
    await waitForAmoRateLimitSlot();
    return request();
  });

  amoRequestQueue = scheduled.then(
    () => undefined,
    () => undefined
  );

  return scheduled;
}

function isRetryableAmoFetchError(error: unknown) {
  return error instanceof Error;
}

export async function amoFetch(path: string, init?: RequestInit, { retry = true } = {}) {
  const env = getServerEnv();
  const maxRetries = retry ? env.AMOCRM_MAX_RETRIES : 0;
  let attempt = 0;

  while (attempt <= maxRetries) {
    init?.signal?.throwIfAborted();
    attempt += 1;

    try {
      const response = await runAmoRequestWithRateLimit(() =>
        fetch(`${env.AMOCRM_BASE_URL ?? AMOCRM_ACCOUNT_BASE_URL}${path}`, {
          ...init,
          headers: {
            ...getAuthHeaders(),
            ...(init?.headers ?? {})
          },
          cache: "no-store"
        })
      );

      if (response.ok) {
        return response;
      }

      const body = await response.text();
      const canRetry =
        RETRYABLE_AMOCRM_STATUS_CODES.has(response.status) &&
        !init?.signal?.aborted && attempt <= maxRetries;

      if (canRetry) {
        await sleep(getRetryDelayMs(attempt, response.headers.get("retry-after")));
        continue;
      }

      throw new AmoCrmResponseError(response.status, body);
    } catch (error) {
      if (error instanceof AmoCrmResponseError) {
        throw error;
      }

      const canRetry = isRetryableAmoFetchError(error) && !init?.signal?.aborted && attempt <= maxRetries;

      if (canRetry) {
        await sleep(getRetryDelayMs(attempt, null));
        continue;
      }

      throw error;
    }
  }

  throw new Error("amoCRM request retries exhausted");
}

function extractObjectType(lead: AmoLeadResponse): string | null {
  const field = lead.custom_fields_values?.find((entry) => entry.field_id === TYPE_OBJECT_FIELD_ID);
  const value = field?.values?.[0]?.value;

  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function normalizeUpdatedAt(value: number | null | undefined): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value * 1000).toISOString();
  }

  return new Date().toISOString();
}

export async function fetchLead(leadId: number): Promise<AmoLeadSnapshot> {
  const response = await amoFetch(`/api/v4/leads/${leadId}`);
  const lead = (await response.json()) as AmoLeadResponse;

  return {
    id: lead.id,
    name: lead.name,
    budget: typeof lead.price === "number" && Number.isFinite(lead.price) ? lead.price : 0,
    updatedAt: normalizeUpdatedAt(lead.updated_at),
    pipelineId: lead.pipeline_id,
    statusId: lead.status_id,
    responsibleUserId: lead.responsible_user_id,
    objectType: extractObjectType(lead),
    kpiFields: Object.fromEntries(KPI_STAGE_ORDER.map((stage) => {
      const fields = KPI_FIELD_IDS[stage];
      const value = (id: number) => lead.custom_fields_values?.find((f) => f.field_id === id)?.values[0]?.value;
      const date = Number(value(fields.date));
      const manager = value(fields.manager);
      const money = value(fields.money);
      return [stage, {
        date: Number.isFinite(date) && date > 0 ? formatDisplayDate(new Date(date * 1000)) : null,
        manager: typeof manager === "string" && manager.trim() ? manager.trim() : null,
        amount: money !== undefined && money !== "" && Number.isFinite(Number(money)) ? Number(money) : null
      }];
    })),
    link: `${AMOCRM_ACCOUNT_BASE_URL}/leads/detail/${lead.id}`
  };
}

async function fetchKpiEvents(leadId: number, updatedAt?: number) {
  const events: AmoHistoryEvent[] = [];
  for (let page = 1; page <= 100; page += 1) {
    const query = new URLSearchParams({
      "filter[entity][]": "lead",
      "filter[entity_id][]": String(leadId),
      limit: "250",
      page: String(page)
    });
    // amoCRM accepts the generic custom field type together with other event types.
    // Combining specific field IDs with status changes is unsupported.
    if (updatedAt !== undefined) {
      query.set("filter[created_at][from]", String(updatedAt - 2));
      query.set("filter[created_at][to]", String(updatedAt + 2));
      query.append("filter[type][]", "sale_field_changed");
    } else {
      query.append("filter[type][]", "lead_status_changed");
      query.append("filter[type][]", "entity_responsible_changed");
      query.append("filter[type][]", "lead_added");
    }
    query.append("filter[type][]", "custom_field_value_changed");
    const response = await amoFetch(`/api/v4/events?${query}`);
    if (response.status === 204) break;
    const data = await response.json() as { _embedded?: { events?: AmoHistoryEvent[] }; _links?: { next?: unknown } };
    events.push(...(data._embedded?.events ?? []).filter(e => e.entity_id === leadId && e.entity_type === "lead"));
    if (!data._links?.next) break;
    if (page === 100) throw new Error(`amoCRM history pagination limit exceeded for lead ${leadId}`);
  }
  return events;
}

export async function fetchKpiInputChanges(leadId: number, updatedAt: number) {
  const events = (await fetchKpiEvents(leadId, updatedAt)).filter(e => Math.abs(e.created_at - updatedAt) <= 2);
  return {
    budget: events.some(e => e.type === "sale_field_changed"),
    managers: events.map(managerChangeStage).filter(stage => stage !== undefined)
  };
}

export async function fetchLeadKpiHistory(lead: AmoLeadSnapshot): Promise<NonNullable<AmoLeadSnapshot["stageHistory"]>> {
  const events = await fetchKpiEvents(lead.id);
  const authors: Record<number, string> = {};
  for (const event of events) {
    const user = event.created_by;
    if (event.type === "lead_status_changed" && event.created_at >= KPI_LAST_ENTRY_FROM &&
        event.value_after[0]?.lead_status?.pipeline_id === MAIN_PIPELINE_ID &&
        user && !resolveManagerNameByUserId(user) && !authors[user]) {
      authors[user] = await fetchUserName(user);
    }
  }
  return resolveLeadStageHistory(lead, events, authors);
}

export async function fetchUserName(userId: number | null): Promise<string> {
  if (!userId) {
    return "Не назначен";
  }

  const response = await amoFetch(`/api/v4/users/${userId}`);
  const payload = (await response.json()) as { id: number; name: string };

  return payload.name;
}

function formatMutationValue(fieldId: number, value: string | number) {
  if (
    fieldId === 1164525 ||
    fieldId === 1164531 ||
    fieldId === 1164537
  ) {
    return displayDateToUnix(String(value));
  }

  return value;
}

export async function patchLeadCustomFields(leadId: number, mutations: AmoFieldMutation[]) {
  if (mutations.length === 0) {
    return;
  }

  const customFieldsValues = mutations.map((mutation) => ({
    field_id: mutation.fieldId,
    values: [
      {
        value: formatMutationValue(mutation.fieldId, mutation.value)
      }
    ]
  }));

  await amoFetch("/api/v4/leads", {
    method: "PATCH",
    body: JSON.stringify([
      {
        id: leadId,
        custom_fields_values: customFieldsValues
      }
    ])
  });
}

export function resetAmoClientStateForTests() {
  amoRequestQueue = Promise.resolve();
  nextAllowedAmoRequestAt = 0;
}
