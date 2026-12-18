import { afterEach, describe, expect, it, vi } from "vitest";
import { AMO_STATUS, KPI_FIELD_IDS, MAIN_PIPELINE_ID } from "@/lib/constants/amocrm";
import {
  buildInstallation, indexCharges, INSTALLATION_DATE_FIELD, monthTitle, moscowDay, type InstallationLead
} from "@/lib/domain/installations";
import { planInstallations, type InstallationTab } from "@/lib/google/installations";
import { installationBatch, syncInstallations } from "@/lib/services/installations";

const mocks = vi.hoisted(() => ({ amo: vi.fn(), values: vi.fn(), meta: vi.fn(), write: vi.fn() }));
vi.mock("@/lib/amocrm/client", () => ({ amoFetch: mocks.amo }));
vi.mock("@/lib/google/sheets", () => ({
  getSheetsClient: () => ({
    env: { GOOGLE_SHEETS_SPREADSHEET_ID: "main", GOOGLE_SHEETS_KP_TAB: "KP new" },
    client: { spreadsheets: { values: { batchGet: mocks.values }, get: mocks.meta, batchUpdate: mocks.write } }
  })
}));
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

const from = "2026-12";
const jan = "2027-01";
const epoch = (date: string) => Date.parse(date + "T00:00:00+03:00") / 1000;
const header = ["Дата", "Время", "KPI", "Название сделки", "Оплата", "Ссылка", "ID сделки"];
const kp = [header, ["22.11.2026", "", "Замер", "Name", 640, "", "42"], [46357, "", "Монтаж", "Name", 800, "", 42]];
const charges = indexCharges(kp).get(42)!;
function lead(planned?: string, installer = "Филипп"): InstallationLead {
  const field = (field_id: number, value: string | number) => ({ field_id, values: [{ value }] });
  return {
    id: 42, name: "=Name", responsible_user_id: 7268314, pipeline_id: MAIN_PIPELINE_ID,
    status_id: AMO_STATUS.INSTALL, created_at: epoch("2026-11-18"),
    custom_fields_values: [
      field(KPI_FIELD_IDS.measure.manager, "Татьяна"), field(KPI_FIELD_IDS.install.manager, installer),
      field(KPI_FIELD_IDS.install.date, epoch("2026-12-01")),
      ...(planned ? [field(INSTALLATION_DATE_FIELD, epoch(planned))] : [])
    ]
  };
}
const decEntry = buildInstallation(lead("2026-12-27"), charges, from)!;
const janEntry = buildInstallation(lead("2027-01-01"), charges, from)!;
type Plan = ReturnType<typeof planInstallations>;

function apply(tabs: InstallationTab[], plan: Plan) {
  for (const request of plan.requests) {
    const p = request.addSheet?.properties;
    if (p) tabs.push({
      id: p.sheetId!, month: "20" + p.title!.slice(-2) + "-" + p.title!.slice(-5, -3),
      capacity: p.gridProperties!.rowCount!, rows: []
    });
    const addRule = request.addConditionalFormatRule;
    if (addRule) {
      const tab = tabs.find(t => t.id === addRule.rule!.ranges![0].sheetId)!;
      (tab.rules ??= []).splice(addRule.index!, 0, addRule.rule!);
    }
    const insert = request.insertDimension?.range;
    if (insert?.dimension === "COLUMNS") {
      const tab = tabs.find(t => t.id === insert.sheetId)!;
      for (const row of tab.rows) row.unshift(null);
    }
    if (insert?.dimension === "ROWS") {
      const tab = tabs.find(t => t.id === insert.sheetId)!;
      const count = insert.endIndex! - insert.startIndex!;
      tab.rows.splice(insert.startIndex!, 0, ...Array.from({ length: count }, () => []));
      tab.capacity += count;
    }
    const edit = request.updateCells;
    if (!edit) continue;
    if (edit.range) {
      tabs.find(t => t.id === edit.range!.sheetId)!.rows[edit.range.startRowIndex!] = [];
      continue;
    }
    const { sheetId, rowIndex, columnIndex } = edit.start!;
    const tab = tabs.find(t => t.id === sheetId)!;
    for (const [j, row] of edit.rows!.entries()) {
      const current = tab.rows[rowIndex! + j] ??= [];
      for (const [i, cell] of row.values!.entries()) {
        current[columnIndex! + i] = cell.userEnteredValue?.stringValue ?? cell.userEnteredValue?.numberValue ?? cell.userEnteredValue?.formulaValue ?? null;
      }
    }
  }
  return tabs;
}
const created = () => apply([], planInstallations([], [decEntry], [from, jan], [0]));

describe("monthly installation register", () => {
  it("highlights active payouts across A:L with the same yellow as the payout cells", () => {
    const plan = planInstallations([], [{ ...decEntry, status: "Получено" }], [from, jan], []);
    const tabs = apply([], plan);
    const header = plan.requests.find(r => r.updateCells?.start?.rowIndex === 0)!.updateCells!.rows!;
    const yellow = header[0].values![8].userEnteredFormat!.backgroundColor;
    expect(yellow).toEqual({ red: 1, green: 217 / 255, blue: 102 / 255 });
    for (const tab of tabs) {
      expect(tab.rules).toHaveLength(1);
      expect(tab.rules![0].ranges).toEqual([{ sheetId: tab.id, startRowIndex: 4, startColumnIndex: 0, endColumnIndex: 12 }]);
      const rule = tab.rules![0].booleanRule!;
      expect(rule.format!.backgroundColor).toEqual(yellow);
      expect(rule.condition!.values![0].userEnteredValue).toBe(
        '=AND($F5<>"";$M5="";OR($E5="Сверка";$E5="Получено";$E5="Сверка проведена";$E5="Комиссия получена";$E5="Успешно реализовано"))'
      );
    }
    for (const status of ["Сверка", "Ожидание комиссии"]) {
      const change = planInstallations(tabs, [{ ...decEntry, status }], [], []);
      const cells = change.requests[0].updateCells!.rows![0].values!;
      expect(cells.every(c => !c.userEnteredFormat?.backgroundColor)).toBe(true);
      apply(tabs, change);
    }
  });

  it("adds the rule to existing sheets once, preserving other formatting rules", () => {
    const tabs = created();
    const tab = tabs[0];
    tab.rules = [{ ranges: [{ sheetId: tab.id }], booleanRule: { condition: { type: "NOT_BLANK" } } }];
    const first = planInstallations(tabs, [decEntry], [], []);
    expect(first.requests).toHaveLength(1);
    apply(tabs, first);
    expect(tab.rules[1].booleanRule?.condition?.type).toBe("NOT_BLANK");
    const range = tab.rules[0].ranges![0];
    range.endRowIndex = tab.capacity;
    expect(planInstallations(tabs, [decEntry], [], []).requests).toEqual([]);
    range.endRowIndex = 10;
    expect(planInstallations(tabs, [decEntry], [], []).requests[0].updateConditionalFormatRule?.index).toBe(0);
  });

  it("adds each month at the far left, newest first, with separate overall and payout totals", () => {
    const plan = planInstallations([], [{ ...janEntry, id: 43 }, decEntry], [jan, from], []);
    const order = ["KP new", "ЗП new"];
    for (const request of plan.requests) {
      const sheet = request.addSheet?.properties;
      if (sheet) {
        expect(sheet.index).toBe(0);
        order.splice(sheet.index!, 0, sheet.title!);
      }
    }
    expect(order).toEqual(["01-27", "12-26", "KP new", "ЗП new"]);
    for (const tab of apply([], plan)) {
      expect(tab.rows[0].slice(6, 13)).toEqual([
        "Татьяна", "=SUM(G4:I4)", "=SUM(G3:I3)", "Филипп", "=SUM(J4:L4)", "=SUM(J3:L3)", "Перенос"
      ]);
      for (const [i, column] of [..."GHIJKL"].entries()) {
        const common = `${column}$5:${column};$M$5:$M;"";$F$5:$F;"<>"`;
        expect(tab.rows[3][6 + i]).toBe(`=SUMIFS(${common})`);
        expect(tab.rows[2][6 + i]).toBe("=" + ["Сверка", "Получено", "Сверка проведена",
          "Комиссия получена", "Успешно реализовано"].map(stage =>
            `SUMIFS(${common};$E$5:$E;"${stage}")`).join("+"));
      }
    }
  });

  it.each([2, 4])("migrates legacy sheets with %i header rows before a simultaneous transfer", count => {
    const tabs = created();
    const tab = tabs[0];
    const original = tab.rows[4].slice(1, 12);
    for (const row of tab.rows) row.shift();
    if (count === 2) {
      tab.rows.splice(2, 2);
      for (const col of [6, 7, 9, 10]) tab.rows[0][col] = null;
    } else {
      tab.rows[2][2] = "Сумма бонусов";
      tab.rows[3][2] = "Сумма проверенных бонусов (к выдаче)";
    }
    const change = planInstallations(tabs, [janEntry], [], []);
    expect(change.requests.filter(r => r.insertDimension)).toHaveLength(count === 2 ? 2 : 1);
    expect(change.requests.find(r => r.repeatCell)?.repeatCell?.range?.startRowIndex).toBe(4);
    apply(tabs, change);
    expect(tab.rows[4].slice(0, 12)).toEqual([1, ...original]);
    expect(tab.rows[4][12]).toBe("01-27");
    expect(planInstallations(tabs, [janEntry], [], []).requests).toEqual([]);
  });

  it("repairs the numbered sheet once and closes numbering gaps without changing deal IDs", () => {
    const tabs = created();
    const tab = tabs[0];
    tab.rows[2][3] = "Сумма бонусов";
    tab.rows[3][3] = "Сумма проверенных бонусов (к выдаче)";
    tab.rows[3][6] = "=SUM(G5:G)";
    tab.rows[4][0] = null;
    const second = { ...decEntry, id: 43 };
    const plan = planInstallations(tabs, [decEntry, second], [], []);
    expect(plan.requests.some(r => r.insertDimension)).toBe(false);
    apply(tabs, plan);
    expect(tab.rows[3][6]).toContain("$M$5:$M");
    expect(tab.rows.slice(4).map(r => [r[0], r[5]])).toEqual([[1, "42"], [2, "43"]]);
    apply(tabs, planInstallations(tabs, [second], [], [], [42]));
    expect(tab.rows[4]).toEqual([]);
    expect(tab.rows[5].slice(0, 6)).toEqual([1, decEntry.created, decEntry.planned, "=Name", "Монтаж назначен", "43"]);
    expect(planInstallations(tabs, [second], [], []).requests).toEqual([]);
  });

  it("excludes Artem even with another KPI manager and preserves other owners without charges", () => {
    const dated = lead("2026-12-10");
    for (const status_id of [AMO_STATUS.INSTALL, AMO_STATUS.AWAITING_COMMISSION,
      AMO_STATUS.SALARY_RECONCILED, AMO_STATUS.COMMISSION_RECEIVED]) {
      const excluded = { ...dated, status_id, responsible_user_id: 8445565 };
      expect(buildInstallation(excluded, charges, from)).toBeNull();
      expect(buildInstallation(excluded, {}, from)).toBeNull();
    }
    expect(buildInstallation({ ...dated, responsible_user_id: 444 }, {}, from)).not.toBeNull();
  });

  it("withdraws an existing installation after transfer to Artem, but not for incomplete owner data", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-15T08:00:00Z"));
    const tabs = created();
    mocks.meta.mockResolvedValue({ data: { sheets: tabs.map(t => ({
      conditionalFormats: t.rules, properties: { title: monthTitle(t.month), sheetId: t.id, gridProperties: { rowCount: t.capacity } }
    })) } });
    mocks.values.mockResolvedValue({ data: { valueRanges: [{ values: kp }, ...tabs.map(t => ({ values: t.rows }))] } });
    const response = (responsible_user_id?: number) => Response.json({
      _embedded: { leads: [{ ...lead("2027-01-03"), responsible_user_id }] }
    });
    mocks.amo.mockResolvedValueOnce(response()).mockResolvedValueOnce(response(8445565));
    expect(await syncInstallations(from, [], 10000)).toMatchObject({ removed: 0, added: 0, moved: 0 });
    expect(mocks.write).not.toHaveBeenCalled();
    expect(await syncInstallations(from, [], 10000)).toMatchObject({ removed: 1, added: 0, moved: 0 });
    expect(mocks.write.mock.calls[0][0].requestBody.requests).toMatchObject([
      { updateCells: { range: { sheetId: tabs[0].id, startRowIndex: 4, endRowIndex: 5 } } }
    ]);
  });

  it("uses the Moscow installation date even across New Year and includes charges from earlier months", () => {
    expect(janEntry).toMatchObject({
      month: jan, created: moscowDay(epoch("2026-11-18")), planned: 46388, status: "Монтаж назначен",
      amounts: [640, null, null, null, 800, null]
    });
    expect(monthTitle(janEntry.month)).toBe("01-27");
    expect(buildInstallation(lead("2026-12-07"), { measure: charges.measure }, from)?.month).toBe(from);
    expect(buildInstallation({ ...lead("2026-12-07"), pipeline_id: 7 }, charges, from)).toBeNull();
  });

  it("requires a real scheduled date and the installation stage or a later successful stage", () => {
    const dated = lead("2026-12-10");
    expect(buildInstallation(lead(), charges, from)).toBeNull();
    expect(buildInstallation(lead("2026-11-30"), charges, from)).toBeNull();
    const active: number[] = [AMO_STATUS.INSTALL, AMO_STATUS.AWAITING_COMMISSION, AMO_STATUS.SALARY_RECONCILED, AMO_STATUS.COMMISSION_RECEIVED];
    for (const status_id of Object.values(AMO_STATUS)) {
      expect(Boolean(buildInstallation({ ...dated, status_id }, charges, from))).toBe(active.includes(status_id));
    }
    expect(buildInstallation(dated, {}, from)?.amounts).toEqual([null, null, null, null, null, null]);
    expect(buildInstallation(dated, { install: { amount: 0, day: 46357 } }, from)?.amounts)
      .toEqual([null, null, null, null, 0, null]);
  });

  it("recreates the template, keeps names literal, and never duplicates rows on replay", () => {
    const plan = planInstallations([], [decEntry], [from, jan], [0, 1202612]);
    expect(plan.created).toEqual(["12-26", "01-27"]);
    expect(plan.requests.filter(r => r.mergeCells)).toHaveLength(16);
    expect(plan.requests[0].addSheet?.properties?.gridProperties).toMatchObject({ frozenRowCount: 4, frozenColumnCount: 3 });
    expect(plan.requests[0].addSheet?.properties?.sheetId).not.toBe(1202612);
    const body = plan.requests.find(r => r.updateCells?.start?.rowIndex === 4)?.updateCells?.rows?.[0].values;
    expect(body?.[2].userEnteredFormat?.wrapStrategy).toBe("WRAP");
    expect(body?.[4].userEnteredFormat?.textFormat?.link?.uri).toBe("https://dveriopt24.amocrm.ru/leads/detail/42");
    const tabs = apply([], plan);
    expect(tabs[0].rows[4]).toEqual([1, decEntry.created, decEntry.planned, "=Name", "Монтаж назначен", "42",
      640, null, null, null, 800, null, null]);
    expect(planInstallations(tabs, [decEntry], [from, jan], []).requests).toEqual([]);
  });

  it("moves all KPI together, keeps a grey snapshot, and reactivates the old row on a return", () => {
    const tabs = created();
    const before = tabs[0].rows[4].slice(0, 12);
    const move = planInstallations(tabs, [janEntry], [], []);
    expect(move).toMatchObject({ moved: 1, added: 1, updated: 0 });
    const grey = move.requests.find(r => r.repeatCell)?.repeatCell!;
    expect(grey.range).toMatchObject({ sheetId: tabs[0].id, startRowIndex: 4, startColumnIndex: 0, endColumnIndex: 12 });
    const rgb = grey.cell?.userEnteredFormat?.textFormat?.foregroundColorStyle?.rgbColor;
    expect(rgb?.red).toBeGreaterThan(0.7);
    expect(rgb?.red).toBe(rgb?.green);
    expect(rgb?.green).toBe(rgb?.blue);
    apply(tabs, move);
    expect(tabs[0].rows[4].slice(0, 12)).toEqual(before);
    expect(tabs[0].rows[4][12]).toBe("01-27");
    expect(tabs[1].rows[4][2]).toBe(46388);
    expect(planInstallations(tabs, [janEntry], [], []).requests).toEqual([]);
    const back = planInstallations(tabs, [decEntry], [], []);
    expect(back).toMatchObject({ moved: 1, added: 0, updated: 1 });
    apply(tabs, back);
    expect(tabs.map(t => [t.rows.length, t.rows[4][12]])).toEqual([[5, null], [5, "12-26"]]);
  });

  it("updates one row after a manager correction, status and budget change or same-month date change", () => {
    const tabs = created();
    const newLead = { ...lead("2026-12-30", "Татьяна"), status_id: AMO_STATUS.SALARY_RECONCILED };
    const entry = buildInstallation(newLead, { ...charges, install: { amount: 920, day: 46357 } }, from)!;
    const change = planInstallations(tabs, [entry], [], []);
    expect(change).toMatchObject({ updated: 1, added: 0, moved: 0 });
    apply(tabs, change);
    expect(tabs[0].rows[4].slice(4, 12)).toEqual(["Сверка", "42", 640, 920, null, null, null, null]);
  });

  it("keeps deals with identical names separate and refuses duplicate IDs or changed headers", () => {
    const tabs = created();
    apply(tabs, planInstallations(tabs, [{ ...decEntry, id: 99 }], [], []));
    expect(tabs[0].rows.slice(4).map(row => row[5])).toEqual(["42", "99"]);
    tabs[0].rows[5][5] = "42";
    expect(() => planInstallations(tabs, [], [], [])).toThrow(/Ambiguous/);
    tabs[0].rows[0][1] = "Other";
    expect(() => planInstallations(tabs, [], [], [])).toThrow(/header/);
  });

  it("checks webhook deals first and revisits all older leads in bounded batches", () => {
    const ids = Array.from({ length: 155 }, (_, i) => i + 1);
    const batches = [0, 1, 2].map(n => installationBatch(ids, [155, 999, 155], n));
    expect(batches.every(b => b.length <= 62 && b[0] === 155 && b.includes(999))).toBe(true);
    expect(new Set(batches.flat())).toEqual(new Set([...ids, 999]));
  });

  it("uses the original short month tabs, including dotted titles, and skips old generated copies", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-15T08:00:00Z"));
    const tabs = created();
    const sheets = ["12-26", "01.27", "Монтажи 12.26", "Монтажи 01.27", "12-26 (копия)", "13-26"].map((title, i) => ({
      properties: { title, sheetId: i + 1, gridProperties: { rowCount: 1000 } },
      conditionalFormats: tabs[i]?.rules
    }));
    mocks.meta.mockResolvedValue({ data: { sheets } });
    mocks.values.mockResolvedValue({ data: { valueRanges: [{ values: kp }, ...tabs.map(t => ({ values: t.rows }))] } });
    mocks.amo.mockResolvedValueOnce(Response.json({ _embedded: { leads: [lead("2026-12-27")] } }));
    expect(await syncInstallations(from, [], 10000)).toMatchObject({ added: 0, created: [] });
    expect(mocks.values.mock.calls[0][0].ranges).toEqual(["'KP new'!A:G", "'12-26'!A:M", "'01.27'!A:M"]);
    expect(mocks.write).not.toHaveBeenCalled();
    sheets[2].properties.title = "12.26";
    await expect(syncInstallations(from, [], 10000)).rejects.toThrow(/Ambiguous installation month/);
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("discovers scheduled deals with no KP new rows and creates blank manager cells", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-15T08:00:00Z"));
    mocks.meta.mockResolvedValue({ data: { sheets: [] } });
    mocks.values.mockResolvedValue({ data: { valueRanges: [{ values: [header] }] } });
    mocks.amo.mockResolvedValueOnce(Response.json({ _embedded: { leads: [lead("2026-12-30")] } }));
    expect(await syncInstallations(from, [], 10000)).toMatchObject({ added: 1, created: ["12-26", "01-27"] });
    const query = new URL(mocks.amo.mock.calls[0][0], "https://example.test").searchParams;
    expect(query.get("filter[statuses][0][pipeline_id]")).toBe(String(MAIN_PIPELINE_ID));
    const tabs = apply([], mocks.write.mock.calls[0][0].requestBody);
    expect(tabs[0].rows[4].slice(6, 12)).toEqual([null, null, null, null, null, null]);
  });

  it("keeps historical snapshots when a confirmed rollback removes the active installation", () => {
    const tabs = created();
    apply(tabs, planInstallations(tabs, [janEntry], [], []));
    expect(planInstallations(tabs, [], [], []).requests).toEqual([]);
    const remove = planInstallations(tabs, [], [], [], [42]);
    expect(remove.requests).toHaveLength(1);
    expect(planInstallations(tabs, [], [], [], [], new Set([42])).removed).toBe(2);
    expect(remove.requests[0].updateCells?.range).toMatchObject({
      sheetId: tabs[1].id, startRowIndex: 4, endRowIndex: 5, startColumnIndex: 0, endColumnIndex: 13
    });
  });

  it("only removes a missing lead after a positive deletion confirmation", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-15T08:00:00Z"));
    const tabs = created();
    mocks.meta.mockResolvedValue({ data: { sheets: tabs.map(t => ({
      conditionalFormats: t.rules, properties: { title: monthTitle(t.month), sheetId: t.id, gridProperties: { rowCount: t.capacity } }
    })) } });
    mocks.values.mockResolvedValue({ data: { valueRanges: [{ values: kp }, ...tabs.map(t => ({ values: t.rows }))] } });
    const missing = () => new Response(null, { status: 204 });
    mocks.amo.mockResolvedValueOnce(missing()).mockResolvedValueOnce(missing()).mockResolvedValueOnce(missing());
    expect(await syncInstallations(from, [], 10000)).toMatchObject({ removed: 0 });
    expect(mocks.write).not.toHaveBeenCalled();
    mocks.amo.mockResolvedValueOnce(missing()).mockResolvedValueOnce(missing())
      .mockResolvedValueOnce(Response.json({ _embedded: { leads: [{ id: 42, is_deleted: true }] } }));
    expect(await syncInstallations(from, [], 10000)).toMatchObject({ removed: 1 });
    expect(mocks.amo.mock.calls[5][0]).toContain("only_deleted");
  });

  it("uses one atomic main-book write and re-reads positions before applying a date-only move", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-31T20:59:00Z"));
    const tabs = created();
    mocks.meta.mockResolvedValue({ data: { sheets: tabs.map(t => ({
      conditionalFormats: t.rules, properties: { title: monthTitle(t.month), sheetId: t.id, gridProperties: { rowCount: t.capacity } }
    })) } });
    const read = () => ({ data: { valueRanges: [{ values: kp }, ...tabs.map(t => ({ values: structuredClone(t.rows) }))] } });
    mocks.values.mockResolvedValueOnce(read());
    tabs[0].rows.splice(4, 0, []);
    mocks.values.mockResolvedValueOnce(read());
    mocks.amo.mockResolvedValueOnce(Response.json({ _embedded: { leads: [lead("2027-01-01")] } }));
    expect(await syncInstallations(from, [42], 10000)).toMatchObject({ added: 1, moved: 1, created: [] });
    expect(mocks.write).toHaveBeenCalledTimes(1);
    const [params, options] = mocks.write.mock.calls[0];
    expect(params.spreadsheetId).toBe("main");
    expect(params.requestBody.requests).toContainEqual(expect.objectContaining({
      repeatCell: expect.objectContaining({ range: expect.objectContaining({ startRowIndex: 5 }) })
    }));
    expect(options.retry).toBe(false);
  });
});
