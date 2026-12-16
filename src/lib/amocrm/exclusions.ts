import { amoFetch } from "@/lib/amocrm/client";
import { EXCLUDED_RESPONSIBLE_USER_ID } from "@/lib/constants/amocrm";
import { isExcludedResponsibleUser } from "@/lib/domain/amocrm-kpi";

type Owner = { id: number; responsible_user_id: number; is_deleted?: boolean };

// Require positive confirmation from the live lead. An omitted or deleted
// lead, a user name in the title or an old KPI field cannot trigger removal.
export async function excludedDealIds(ids: number[], signal?: AbortSignal) {
  const excluded = new Set<number>();
  for (let i = 0; i < ids.length; i += 75) {
    const batch = ids.slice(i, i + 75);
    const query = new URLSearchParams({
      limit: "75", "filter[responsible_user_id][]": String(EXCLUDED_RESPONSIBLE_USER_ID)
    });
    for (const id of batch) query.append("filter[id][]", String(id));
    const response = await amoFetch(`/api/v4/leads?${query}`, { signal });
    if (response.status === 204) continue;
    const data = await response.json() as { _embedded: { leads: Owner[] } };
    for (const lead of data._embedded.leads) {
      if (batch.includes(lead.id) && !lead.is_deleted && isExcludedResponsibleUser(lead.responsible_user_id)) {
        excluded.add(lead.id);
      }
    }
  }
  return excluded;
}
