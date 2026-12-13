import { KPI_FIELD_IDS, KPI_STAGE_ORDER } from "@/lib/constants/amocrm";
import type { KpiStage } from "@/lib/types";

type FieldValue = { custom_field_value?: { field_id: number; text?: string; timestamp?: number; is_masked?: boolean } };
export type FieldEvent = {
  id: string;
  type: string;
  entity_type: string;
  entity_id: number;
  created_at: number;
  created_by: number;
  value_before?: FieldValue[] | null;
  value_after?: FieldValue[] | null;
};

export type ManagerChange = {
  id: string;
  dealId: number;
  stage: KpiStage;
  changedAt: number;
  editorId: number;
  before: string;
  after: string;
};

export type ManagerAuditEntry = ManagerChange & {
  leadName: string;
  editor: string;
  snapshots: { date: number | null; amount: number | null }[];
};

export const fieldEventType = (id: number) => `custom_field_${id}_value_changed`;
const order = (a: FieldEvent, b: FieldEvent) => a.created_at - b.created_at || a.id.localeCompare(b.id);

function valueOf(values: FieldValue[] | null | undefined, fieldId: number) {
  const field = values?.[0]?.custom_field_value;
  return field?.field_id === fieldId && !field.is_masked ? field : undefined;
}

// Use the actual before/after values, including automated changes. Comparing
// two reads of the current lead would miss A → B → A between queue ticks.
export function managerChanges(events: FieldEvent[]): ManagerChange[] {
  const result = new Map<string, ManagerChange>();
  for (const event of [...events].sort(order)) {
    if (!event.id || event.entity_type !== "lead" || !event.entity_id || !event.created_at) continue;
    const stage = KPI_STAGE_ORDER.find(key => fieldEventType(KPI_FIELD_IDS[key].manager) === event.type);
    if (!stage) continue;
    const field = KPI_FIELD_IDS[stage].manager;
    const before = valueOf(event.value_before, field)?.text?.trim();
    const after = valueOf(event.value_after, field)?.text?.trim();
    if (!before || !after || before.toLowerCase() === after.toLowerCase()) continue;
    result.set(event.id, {
      id: event.id, stage, dealId: event.entity_id, changedAt: event.created_at,
      editorId: event.created_by, before, after
    });
  }
  return [...result.values()];
}

export function auditSnapshots(change: ManagerChange, events: FieldEvent[]): ManagerAuditEntry["snapshots"] {
  const fields = KPI_FIELD_IDS[change.stage];
  const history = events.filter(e => e.entity_type === "lead" && e.entity_id === change.dealId).sort(order);

  // Fields saved in the same amoCRM edit have separate IDs and share a timestamp.
  // Never substitute today's amount for the amount at the time of the transfer.
  function snapshot(fieldId: number, after: boolean) {
    const fieldEvents = history.filter(e => e.type === fieldEventType(fieldId));
    const sameEdit = fieldEvents.filter(e => e.created_at === change.changedAt && e.created_by === change.editorId);
    const previous = fieldEvents.filter(e => e.created_at < change.changedAt ||
      (e.created_at === change.changedAt && e.id < change.id)).at(-1);
    const values = sameEdit.length
      ? (after ? sameEdit.at(-1)?.value_after : sameEdit[0].value_before)
      : previous?.value_after;
    return { field: valueOf(values, fieldId), empty: values?.length === 0 };
  }

  return [false, true].map(after => {
    const date = snapshot(fields.date, after).field?.timestamp;
    const money = snapshot(fields.money, after);
    // amoCRM encodes zero in these numeric fields as an empty value array.
    const amount = money.empty ? 0 : Number(money.field?.text);
    return {
      date: date && Number.isFinite(date) ? date : null,
      amount: Number.isFinite(amount) ? amount : null
    };
  });
}
