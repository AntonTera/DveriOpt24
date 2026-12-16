import { afterEach, describe, expect, it, vi } from "vitest";
import { KPI_FIELD_IDS, MAIN_PIPELINE_ID } from "@/lib/constants/amocrm";
import {
  auditSnapshots, fieldEventType, managerChanges, type FieldEvent, type ManagerAuditEntry
} from "@/lib/domain/manager-audit";
import { AUDIT_HEADERS, AUDIT_TAB, auditIndex, auditRequests, auditRows } from "@/lib/google/manager-audit";
import { syncManagerAudit } from "@/lib/services/manager-audit";

const mocks = vi.hoisted(() => ({ amo: vi.fn(), values: vi.fn(), meta: vi.fn(), write: vi.fn() }));
vi.mock("@/lib/amocrm/client", () => ({ amoFetch: mocks.amo }));
vi.mock("@/lib/google/sheets", () => ({
  getSheetsClient: () => ({
    env: { GOOGLE_SHEETS_SPREADSHEET_ID: "main" },
    client: { spreadsheets: { values: { get: mocks.values }, get: mocks.meta, batchUpdate: mocks.write } }
  })
}));

const time = Date.parse("2026-12-10T12:26:28+03:00") / 1000;
const day = Date.parse("2026-12-10T00:00:00+03:00") / 1000;
const { manager, date, money } = KPI_FIELD_IDS.measure;

function event(id: string, field: number, before: string | null, after: string | null, at = time): FieldEvent {
  const values = (text: string | null) => text == null ? [] : [{
    custom_field_value: { field_id: field, text, timestamp: field === date ? Number(text) : undefined }
  }];
  return {
    id, entity_type: "lead", entity_id: 42, type: fieldEventType(field),
    created_at: at, created_by: 7268314, value_before: values(before), value_after: values(after)
  };
}

const first = event("a", manager, "Филипп", "Татьяна");
const second = { ...event("b", manager, "Татьяна", "Филипп"), created_by: 0 };
const [change] = managerChanges([first]);
const entry: ManagerAuditEntry = {
  ...change, editor: "Филипп", leadName: "=test", snapshots: [{ date: day, amount: 0 }, { date: day, amount: 500 }]
};

function values(rows: ReturnType<typeof auditRows>) {
  return rows.map(row => row.values!.map(c => c.userEnteredValue?.stringValue ?? c.userEnteredValue?.numberValue ?? ""));
}

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("manager event history", () => {
  it("preserves fast manual and automatic reversals, even with repeated or unordered events", () => {
    expect(managerChanges([second, first, second])).toMatchObject([
      { id: "a", stage: "measure", before: "Филипп", after: "Татьяна", editorId: 7268314 },
      { id: "b", stage: "measure", before: "Татьяна", after: "Филипп", editorId: 0 }
    ]);
  });

  it("includes each KPI field and ignores non-replacements and other objects", () => {
    const changes = managerChanges([
      event("a", KPI_FIELD_IDS.work.manager, " A ", " B "),
      event("b", KPI_FIELD_IDS.install.manager, "B", "A"),
      event("c", manager, " Филипп", "филипп "), event("d", manager, null, "Филипп"),
      event("e", manager, "Филипп", null), event("f", money, "1", "2"),
      { ...first, id: "g", entity_type: "contact" },
      { ...first, id: "h", value_after: [{ custom_field_value: { field_id: manager, text: "***", is_masked: true } }] }
    ]);
    expect(changes).toMatchObject([{ stage: "work", before: "A", after: "B" }, { stage: "install" }]);
  });

  it("uses the historical zero amount and date, independent of later recalculation", () => {
    const before = { date: day, amount: 0 };
    expect(auditSnapshots(change, [
      event("e", money, null, "1104", time + 1), event("d", money, null, null, time - 5),
      event("c", date, null, String(day), time - 10),
      { ...event("b", money, null, "300", time - 1), entity_id: 43 }
    ])).toEqual([before, before]);
    expect(auditSnapshots(change, [])).toEqual([{ date: null, amount: null }, { date: null, amount: null }]);
  });

  it("captures distinct dates and amounts saved with the manager edit", () => {
    expect(auditSnapshots(change, [
      event("z", money, "300", "500"), event("y", date, String(day - 86400), String(day))
    ])).toEqual([{ date: day - 86400, amount: 300 }, { date: day, amount: 500 }]);
  });
});

describe("audit sheet", () => {
  it("appends both rows with their event ID atomically and skips a replay", () => {
    const plan = auditRequests(12, auditIndex([]), [entry, entry]);
    expect(plan.added).toBe(1);
    const appends = plan.requests.filter(r => r.appendCells);
    expect(appends).toHaveLength(1);
    const { rows, sheetId } = appends[0].appendCells!;
    expect(sheetId).toBe(12);
    const data = values(rows!);
    expect(data).toEqual([
      AUDIT_HEADERS,
      [expect.any(Number), "Было", "Филипп", "Замер", 46366, 0, "Филипп", 42, "=test", "Открыть", "a"],
      [expect.any(Number), "Стало", "Татьяна", "Замер", 46366, 500, "Филипп", 42, "=test", "Открыть", "a"]
    ]);
    expect(rows![2].values![9].userEnteredFormat?.textFormat?.link?.uri).toBe("https://dveriopt24.amocrm.ru/leads/detail/42");
    expect(auditIndex(data).latest).toBe(time);
    expect(auditRequests(12, auditIndex(data), [entry])).toEqual({ requests: [], added: 0 });
  });

  it("stops on an invalid header, a half pair or duplicate entries", () => {
    const [before, after] = values(auditRows(entry));
    expect(() => auditIndex([["Other"]])).toThrow(/header/);
    expect(() => auditIndex([AUDIT_HEADERS, before])).toThrow(/Incomplete/);
    expect(() => auditIndex([AUDIT_HEADERS, before, after, before])).toThrow(/Invalid/);
  });

  it("does not export manager changes on an excluded owner's deal", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime((time + 30) * 1000);
    mocks.values.mockResolvedValue({ data: { values: [AUDIT_HEADERS] } });
    mocks.amo.mockResolvedValueOnce(Response.json({ _embedded: { events: [first, second] } }))
      .mockResolvedValueOnce(Response.json({ name: "Lead", pipeline_id: MAIN_PIPELINE_ID, responsible_user_id: 8445565 }));
    expect(await syncManagerAudit("2026-12-01", 10000)).toEqual({ added: 0 });
    expect(mocks.amo).toHaveBeenCalledTimes(2);
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("paginates, shares concurrent runs, and re-reads both IDs after a lost write response", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime((time + 30) * 1000);
    const api = (events: FieldEvent[], next = false) => Response.json({
      _embedded: { events }, _links: next ? { next: {} } : {}
    });
    const data: (string | number)[][] = [AUDIT_HEADERS];
    mocks.values.mockImplementation(async () => ({ data: { values: data } }));
    mocks.meta.mockResolvedValue({ data: { sheets: [{ properties: { title: AUDIT_TAB, sheetId: 123 } }] } });
    mocks.amo.mockResolvedValueOnce(api([second], true))
      .mockResolvedValueOnce(api([first, second, { ...first, id: "early", created_at: 1 }]))
      .mockResolvedValueOnce(Response.json({ name: "Lead", pipeline_id: MAIN_PIPELINE_ID }))
      .mockResolvedValueOnce(api([event("z", money, null, "500", time - 2)]))
      .mockResolvedValueOnce(api([first, second]));
    mocks.write.mockImplementation(async req => {
      data.push(...values(req.requestBody.requests[0].appendCells.rows));
      throw new Error("response lost");
    });
    const run = () => syncManagerAudit("2026-12-01", 10000);
    const initial = run();
    expect(run()).toBe(initial);
    await expect(initial).rejects.toThrow("response lost");
    expect(data.slice(1).map(row => [row[1], row[2], row[5], row[6], row[10]])).toEqual([
      ["Было", "Филипп", 500, "Филипп", "a"], ["Стало", "Татьяна", 500, "Филипп", "a"],
      ["Было", "Татьяна", 500, "Автоматически", "b"], ["Стало", "Филипп", 500, "Автоматически", "b"]
    ]);
    expect(mocks.values.mock.calls[0][0]).toMatchObject({ spreadsheetId: "main", range: "'Изменение менеджера KPI'!A:K" });
    expect(mocks.write).toHaveBeenCalledWith(
      expect.objectContaining({ spreadsheetId: "main" }), expect.objectContaining({ retry: false })
    );
    expect(await run()).toEqual({ added: 0 });
    expect(mocks.write).toHaveBeenCalledTimes(1);
  });
});
