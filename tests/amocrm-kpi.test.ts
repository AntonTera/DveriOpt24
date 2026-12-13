import { describe, expect, it } from "vitest";
import { AMO_STATUS, getStatusSort, KPI_LAST_ENTRY_FROM } from "@/lib/constants/amocrm";
import { missingKpiHistoryStages, resolveLeadStageHistory, shouldHandleAmoKpiStatus, type AmoHistoryEvent } from "@/lib/domain/amocrm-kpi";
import { AmoLeadSnapshot } from "@/lib/types";

const lead: AmoLeadSnapshot = {
  id: 30574649, name: "KPI regression", budget: 12500, updatedAt: "2026-10-30T07:41:48Z",
  pipelineId: 4908391, statusId: AMO_STATUS.AWAITING_COMMISSION,
  responsibleUserId: 7268314, objectType: "Входная", link: "https://dveriopt24.amocrm.ru/leads/detail/30574649"
};
function transition(id: string, at: number, before: number, after: number, pipelineId = 4908391): AmoHistoryEvent {
  return { id, type: "lead_status_changed", created_at: at,
    value_before: [{ lead_status: { id: before, pipeline_id: pipelineId } }],
    value_after: [{ lead_status: { id: after, pipeline_id: pipelineId } }] };
}

describe("KPI stage history", () => {
  it("recognizes all live pipeline stages in order", () => {
    const stages = [AMO_STATUS.NEW, AMO_STATUS.WORK, AMO_STATUS.NEED_IDENTIFIED, AMO_STATUS.MEASURE,
      AMO_STATUS.AWAITING_ARRIVAL, AMO_STATUS.MEASURE_COMPLETED, AMO_STATUS.INSTALL,
      AMO_STATUS.AWAITING_COMMISSION, AMO_STATUS.SALARY_RECONCILED, AMO_STATUS.COMMISSION_RECEIVED];
    expect(stages.every(shouldHandleAmoKpiStatus)).toBe(true);
    expect(stages.map(getStatusSort)).toEqual([10,20,30,40,50,60,70,80,90,10000]);
    expect(shouldHandleAmoKpiStatus(999999)).toBe(false);
    expect(shouldHandleAmoKpiStatus(null)).toBe(false);
  });

  it("recovers the installation date from a skipped-stage transition", () => {
    const result = resolveLeadStageHistory(lead, [
      transition("later", 1793346108, AMO_STATUS.MEASURE, AMO_STATUS.AWAITING_COMMISSION),
      transition("earlier", 1793185130, AMO_STATUS.WORK, AMO_STATUS.MEASURE)
    ]);
    expect(result?.install).toEqual({ occurredAt: "2026-10-30T07:41:48.000Z", manager: "Филипп" });
    expect(result?.measure?.occurredAt).toBe("2026-10-28T10:58:50.000Z");
  });

  it("uses the responsible manager at capture time rather than the event author or current manager", () => {
    const changed: AmoHistoryEvent = { id: "b", type: "entity_responsible_changed", created_at: 200,
      value_before: [{responsible_user: {id: 12043998}}], value_after: [{responsible_user: {id: 7268314}}] };
    const history = resolveLeadStageHistory(lead, [changed, transition("a", 100, AMO_STATUS.MEASURE, AMO_STATUS.INSTALL)]);
    expect(history?.install?.manager).toBe("Людмила");
  });

  it("keeps creation as the first measurement when the deal advances after reassignment", () => {
    const history = resolveLeadStageHistory({ ...lead, statusId: AMO_STATUS.INSTALL }, [
      { id: "a", type: "lead_added", created_at: 100, value_before: [], value_after: [] },
      { id: "b", type: "entity_responsible_changed", created_at: 200,
        value_before: [{ responsible_user: { id: 10985322 } }], value_after: [{ responsible_user: { id: 7268314 } }] },
      transition("c", 300, AMO_STATUS.MEASURE, AMO_STATUS.INSTALL)
    ]);

    expect(history.measure).toEqual({ occurredAt: "1970-01-01T00:01:40.000Z", manager: "Татьяна" });
    expect(history.install).toEqual({ occurredAt: "1970-01-01T00:05:00.000Z", manager: "Филипп" });
  });

  it("does not use refusal or other pipelines as evidence that installation happened", () => {
    expect(resolveLeadStageHistory(lead, [
      transition("a", 100, AMO_STATUS.MEASURE, AMO_STATUS.REFUSED),
      transition("b", 200, AMO_STATUS.MEASURE, AMO_STATUS.INSTALL, 123)
    ])).toEqual({});
  });

  it("preserves the first capture when all transitions predate the rule change", () => {
    const history = resolveLeadStageHistory(lead, [
      transition("a", 100, AMO_STATUS.MEASURE, AMO_STATUS.INSTALL),
      transition("b", 200, AMO_STATUS.INSTALL, AMO_STATUS.MEASURE),
      transition("c", 300, AMO_STATUS.MEASURE, AMO_STATUS.INSTALL)
    ]);
    expect(history?.install?.occurredAt).toBe("1970-01-01T00:01:40.000Z");
  });

  it("requests history only for eligible stages missing capture metadata", () => {
    expect(missingKpiHistoryStages(lead, null)).toEqual(["measure", "install"]);
    expect(missingKpiHistoryStages({...lead, kpiFields: { measure: { date: "28.10.2026", manager: "Филипп", amount: 0 } }}, null)).toEqual(["measure", "install"]);
    expect(missingKpiHistoryStages({...lead, statusId: AMO_STATUS.REFUSED}, null)).toEqual([]);
  });
});

describe("latest KPI visit", () => {
  const start = KPI_LAST_ENTRY_FROM;
  const visit = (id: string, offset: number, before: number, after: number, author = 10985322) =>
    ({ ...transition(id, start + offset, before, after), created_by: author });
  const edit = (id: string, offset: number, name: string, author = 7268314): AmoHistoryEvent => ({
    id, type: "custom_field_1164533_value_changed", created_at: start + offset, created_by: author,
    value_before: [], value_after: [{ custom_field_value: { field_id: 1164533, text: name } }]
  });

  it("uses the last direct entry and its author, including a return from a later stage", () => {
    const history = resolveLeadStageHistory(lead, [
      visit("e", 4, AMO_STATUS.MEASURE, AMO_STATUS.INSTALL, 7268314),
      visit("b", 1, AMO_STATUS.MEASURE, AMO_STATUS.INSTALL, 7268314),
      visit("d", 3, AMO_STATUS.INSTALL, AMO_STATUS.MEASURE),
      visit("a", -10, AMO_STATUS.WORK, AMO_STATUS.MEASURE),
      edit("c", 2, "Филипп")
    ]);
    expect(history.measure).toEqual({ entryId: "d", manager: "Татьяна", occurredAt: new Date((start + 3) * 1000).toISOString() });
    expect(history.install).toMatchObject({ entryId: "e", manager: "Филипп" });
  });

  it("takes a manual correction after a transition and ignores an integration echo", () => {
    const history = resolveLeadStageHistory(lead, [
      edit("c", 1, "Татьяна", 0), edit("b", 0, "Филипп"),
      visit("a", 0, AMO_STATUS.WORK, AMO_STATUS.MEASURE)
    ]);
    expect(history.measure).toMatchObject({ entryId: "a", manager: "Филипп" });
  });

  it("does not reassign the previous KPI on a skipped stage, unrelated pipeline or duplicate status", () => {
    const history = resolveLeadStageHistory(lead, [
      visit("a", 0, AMO_STATUS.WORK, AMO_STATUS.MEASURE),
      visit("b", 1, AMO_STATUS.MEASURE, AMO_STATUS.WORK, 7268314),
      visit("c", 2, AMO_STATUS.WORK, AMO_STATUS.AWAITING_COMMISSION, 7268314),
      transition("d", start + 3, AMO_STATUS.WORK, AMO_STATUS.MEASURE, 12),
      visit("e", 4, AMO_STATUS.MEASURE, AMO_STATUS.MEASURE, 7268314)
    ]);
    expect(history.measure).toMatchObject({ entryId: "a", manager: "Татьяна" });
    expect(history.install?.manager).toBe("Филипп");
  });

  it("uses the responsible at the time for an automated transition with no author", () => {
    expect(resolveLeadStageHistory(lead, [visit("a", 10, AMO_STATUS.NEW, AMO_STATUS.WORK, 0)]).work)
      .toMatchObject({ entryId: "a", manager: "Филипп" });
  });
});
