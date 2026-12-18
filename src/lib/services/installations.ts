import { amoFetch } from "@/lib/amocrm/client";
import { MAIN_PIPELINE_ID } from "@/lib/constants/amocrm";
import { isExcludedResponsibleUser } from "@/lib/domain/amocrm-kpi";
import {
  buildInstallation, indexCharges, INSTALLATION_STATUS_LABELS, monthOf, moscowDay, type InstallationLead
} from "@/lib/domain/installations";
import { planInstallations, trackedInstallationIds, type InstallationTab } from "@/lib/google/installations";
import { getSheetsClient } from "@/lib/google/sheets";

const monthPattern = /^20\d\d-(0[1-9]|1[0-2])$/;
const titlePattern = /^(0[1-9]|1[0-2])[.-](\d{2})$/;
const range = (title: string, columns: string) => `'${title.replaceAll("'", "''")}'!${columns}`;

async function readWorkbook(from: string, signal: AbortSignal) {
  const { client, env } = getSheetsClient();
  const api = client.spreadsheets;
  const spreadsheetId = env.GOOGLE_SHEETS_SPREADSHEET_ID;
  const meta = await api.get({
    spreadsheetId, fields: "sheets(properties(sheetId,title,gridProperties(rowCount)),conditionalFormats)"
  }, { signal });
  const sheets = meta.data.sheets ?? [];
  const existing = sheets.flatMap(({ properties: p, conditionalFormats }) => {
    const match = p?.title?.match(titlePattern);
    if (!match || !p?.title || p.sheetId == null || !p.gridProperties?.rowCount) return [];
    const month = `20${match[2]}-${match[1]}`;
    return month < from ? [] : [{ id: p.sheetId, title: p.title, month, capacity: p.gridProperties.rowCount, rules: conditionalFormats ?? [] }];
  });
  // Accept manually dotted titles without creating another sheet for that month.
  if (new Set(existing.map(t => t.month)).size !== existing.length) {
    throw new Error("Ambiguous installation month titles");
  }
  const ranges = [range(env.GOOGLE_SHEETS_KP_TAB, "A:G"), ...existing.map(t => range(t.title, "A:M"))];
  const result = await api.values.batchGet({ spreadsheetId, ranges, valueRenderOption: "UNFORMATTED_VALUE" }, { signal });
  const grids = result.data.valueRanges;
  if (!grids || grids.length !== ranges.length) throw new Error("Missing installation data");
  const tabs: InstallationTab[] = existing.map((t, i) => ({ ...t, rows: grids[i + 1].values ?? [] }));
  const charges = indexCharges(grids[0].values ?? []);
  const usedSheetIds = sheets.map(s => s.properties?.sheetId ?? 0);
  return { api, spreadsheetId, charges, tabs, usedSheetIds };
}

async function fetchDeals(query: URLSearchParams, signal: AbortSignal) {
  const res = await amoFetch(`/api/v4/leads?${query}`, { signal });
  if (res.status === 204) return [];
  const data = await res.json() as { _embedded?: { leads?: (InstallationLead & { is_deleted?: boolean })[] } };
  if (!data._embedded?.leads) throw new Error("Missing amoCRM installation response");
  return data._embedded.leads;
}

export function installationBatch(ids: number[], priority: number[], minute: number) {
  const start = (minute % Math.max(1, Math.ceil(ids.length / 60))) * 60;
  return [...new Set([...priority, ...ids.slice(start, start + 60)])].filter(id => Number.isSafeInteger(id) && id > 0);
}

async function loadInstallations(tracked: number[], priority: number[], signal: AbortSignal) {
  // Discover newly scheduled jobs even if this lead never earns a KPI.
  const query = new URLSearchParams({ limit: "75", "order[updated_at]": "desc" });
  Object.keys(INSTALLATION_STATUS_LABELS).forEach((status, i) => {
    query.set(`filter[statuses][${i}][pipeline_id]`, String(MAIN_PIPELINE_ID));
    query.set(`filter[statuses][${i}][status_id]`, status);
  });
  const leads = new Map((await fetchDeals(query, signal)).map(lead => [lead.id, lead]));
  const deleted: number[] = [];
  const batch = installationBatch(tracked, priority, Math.floor(Date.now() / 60000)).filter(id => !leads.has(id));
  for (let i = 0; i < batch.length; i += 75) {
    const ids = batch.slice(i, i + 75);
    const byId = new URLSearchParams({ limit: "75" });
    for (const id of ids) byId.append("filter[id][]", String(id));
    for (const lead of await fetchDeals(byId, signal)) {
      if (ids.includes(lead.id)) leads.set(lead.id, lead);
    }
    // Missing access alone is insufficient to withdraw a previously recorded job.
    const missing = ids.filter(id => tracked.includes(id) && !leads.has(id));
    if (missing.length) {
      const tombstones = new URLSearchParams({ limit: "75", with: "only_deleted" });
      for (const id of missing) tombstones.append("filter[id][]", String(id));
      for (const lead of await fetchDeals(tombstones, signal)) {
        if (missing.includes(lead.id) && lead.is_deleted) deleted.push(lead.id);
      }
    }
  }
  return { leads: [...leads.values()], deleted };
}

export async function syncInstallations(
  from: string, priority: number[], budgetMs: number, options: { dryRun?: boolean } = {}
) {
  if (!monthPattern.test(from)) throw new Error("Invalid installations start month");
  const signal = AbortSignal.timeout(budgetMs);
  const initial = await readWorkbook(from, signal);
  const today = monthOf(moscowDay(Date.now() / 1000));
  const next = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5)), 1)).toISOString().slice(0, 7);
  const months = [today, next].filter(month => month >= from);
  const tracked = [...new Set(initial.tabs.flatMap(trackedInstallationIds))];
  const { leads, deleted } = await loadInstallations(tracked, priority, signal);
  const excluded = new Set(leads.filter(lead => isExcludedResponsibleUser(lead.responsible_user_id)).map(lead => lead.id));
  function plan(book: typeof initial) {
    const withdrawn = [...deleted];
    const entries = leads.flatMap(lead => {
      const entry = buildInstallation(lead, book.charges.get(lead.id) ?? {}, from);
      if (!entry && tracked.includes(lead.id) && lead.responsible_user_id && lead.status_id && lead.pipeline_id && lead.created_at &&
          lead.custom_fields_values !== undefined) withdrawn.push(lead.id);
      return entry ? [entry] : [];
    });
    return planInstallations(book.tabs, entries, months, book.usedSheetIds, withdrawn, excluded);
  }
  let changes = plan(initial);
  if (!options.dryRun && changes.requests.length) {
    // Recheck names, row positions and amounts immediately before the atomic
    // update. A retry always re-reads both the source and the destination.
    const book = await readWorkbook(from, signal);
    changes = plan(book);
    if (changes.requests.length) {
      await book.api.batchUpdate({
        spreadsheetId: book.spreadsheetId, requestBody: { requests: changes.requests }
      }, { signal, retry: false });
    }
  }
  const { added, updated, moved, removed, created } = changes;
  return { checked: leads.length, added, updated, moved, removed, created };
}
