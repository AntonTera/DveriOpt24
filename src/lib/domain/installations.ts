import { AMO_STATUS, KPI_FIELD_IDS, KPI_STAGE_META, KPI_STAGE_ORDER, MAIN_PIPELINE_ID } from "@/lib/constants/amocrm";
import { isExcludedResponsibleUser } from "@/lib/domain/amocrm-kpi";
import type { KpiStage } from "@/lib/types";

// This is the scheduled work date, independent of the installation KPI timestamp (1164537).
export const INSTALLATION_DATE_FIELD = 1087591;
export const INSTALLATION_STAGES: KpiStage[] = ["measure", "install", "work"];
export const INSTALLATION_MANAGERS = ["Татьяна", "Филипп"] as const;
export const INSTALLATION_STATUS_LABELS: Record<number, string> = {
  [AMO_STATUS.INSTALL]: "Монтаж назначен",
  [AMO_STATUS.AWAITING_COMMISSION]: "Ожидание комиссии",
  [AMO_STATUS.SALARY_RECONCILED]: "Сверка",
  [AMO_STATUS.COMMISSION_RECEIVED]: "Получено"
};
export type InstallationLead = {
  id: number;
  responsible_user_id: number;
  name: string;
  created_at: number;
  pipeline_id: number;
  status_id: number;
  custom_fields_values?: Array<{ field_id: number; values: Array<{ value?: unknown }> }> | null;
};
type Charge = { amount: number; day: number };
export type Charges = Partial<Record<KpiStage, Charge>>;
export type Installation = {
  id: number;
  name: string;
  created: number;
  planned: number;
  month: string;
  status: string;
  amounts: Array<number | null>;
};

const dayMs = 86400000;
export const moscowDay = (seconds: number) => Math.floor((seconds + 3 * 3600) / 86400) + 25569;
export const monthOf = (serial: number) => new Date((serial - 25569) * dayMs).toISOString().slice(0, 7);
export const monthTitle = (month: string) => `Монтажи ${month.slice(5, 7)}.${month.slice(2, 4)}`;

function chargeDay(value: unknown) {
  if (typeof value === "number" && value > 0 && value < 100000) return Math.floor(value);
  const match = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(String(value));
  if (!match) return null;
  const [, d, m, y] = match.map(Number);
  const utc = new Date(Date.UTC(y, m - 1, d));
  return utc.getUTCDate() === d && utc.getUTCMonth() === m - 1 ? utc.getTime() / dayMs + 25569 : null;
}

// Read confirmed amounts from KP new. One deal can have different managers
// for different stages and may have earned a measurement in an earlier month.
export function indexCharges(rows: unknown[][]) {
  const result = new Map<number, Charges>();
  if (rows[0]?.[0] !== "Дата" || rows[0][2] !== "KPI" || rows[0][4] !== "Оплата" || rows[0][6] !== "ID сделки") {
    throw new Error("Unexpected KP new header");
  }
  for (const row of rows.slice(1)) {
    const id = Number(row[6]);
    const stage = KPI_STAGE_ORDER.find(key => KPI_STAGE_META[key].label === row[2]);
    const day = chargeDay(row[0]);
    const amount = Number(row[4]);
    if (!stage || !day || !Number.isSafeInteger(id) || id <= 0 ||
        row[4] == null || row[4] === "" || !Number.isFinite(amount)) continue;
    const charges = result.get(id) ?? {};
    if (!charges[stage] || day >= charges[stage].day) charges[stage] = { day, amount };
    result.set(id, charges);
  }
  return result;
}

export function buildInstallation(lead: InstallationLead, charges: Charges, from: string): Installation | null {
  if (!lead.responsible_user_id || isExcludedResponsibleUser(lead.responsible_user_id)) return null;
  if (lead.pipeline_id !== MAIN_PIPELINE_ID || !lead.created_at || !INSTALLATION_STATUS_LABELS[lead.status_id]) return null;
  const fields = new Map(lead.custom_fields_values?.map(f => [f.field_id, f.values[0]?.value]));
  const timestamp = Number(fields.get(INSTALLATION_DATE_FIELD));
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || timestamp >= 4102444800) return null;
  const planned = moscowDay(timestamp);
  const month = monthOf(planned);
  if (month < from) return null;
  const amounts = INSTALLATION_MANAGERS.flatMap(manager => INSTALLATION_STAGES.map(stage => {
    const charge = charges[stage];
    const owner = String(fields.get(KPI_FIELD_IDS[stage].manager) ?? "").trim();
    return charge && owner === manager ? charge.amount : null;
  }));
  return {
    id: lead.id, name: lead.name, created: moscowDay(lead.created_at), planned,
    month, status: INSTALLATION_STATUS_LABELS[lead.status_id], amounts
  };
}
