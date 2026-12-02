import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/routing/update-responsibles/route";

const mocks = vi.hoisted(() => ({ enqueue: vi.fn(), get: vi.fn() }));
vi.mock("@/lib/routing/repository", () => ({
  enqueueRoutingJobs: mocks.enqueue,
  getManualShiftRequest: mocks.get
}));

const url = "https://example.test/routing/update-responsibles";
const navigation = { "sec-fetch-user": "?1", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };

function post(action = "start", headers: Record<string, string> = {}) {
  return POST(new Request(url, {
    method: "POST",
    headers: { "x-dveri-shift-action": action, "sec-fetch-site": "same-origin", ...headers }
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("CRM_ROUTING_ENABLED", "true");
  vi.stubEnv("CRM_SHIFT_ROTATION_ENABLED", "true");
  vi.stubEnv("CRM_SHIFT_LINK_SECRET", "");
});
afterEach(() => vi.unstubAllEnvs());

describe("manual shift link", () => {
  it("allows a browser click without a code and keeps preview requests passive", async () => {
    const click = await GET(new Request(url, { headers: navigation }));
    expect(click.status).toBe(200);
    const html = await click.text();
    expect(html).toContain('data-auto-run="true"');
    expect(html).toContain("Проверить график");
    expect(html).not.toContain("Код доступа");
    expect(click.headers.get("set-cookie")).toBeNull();
    const preview = await GET(new Request(url));
    expect(await preview.text()).toContain('data-auto-run="false"');
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("rejects direct cross-site posts, enrollment and starts while rotation is disabled", async () => {
    expect((await post("start", { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await post("enroll")).status).toBe(400);
    vi.stubEnv("CRM_SHIFT_ROTATION_ENABLED", "false");
    expect((await GET(new Request(url))).status).toBe(404);
    expect((await post()).status).toBe(404);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("queues a schedule check without a session and reports no rotation if the owner matches", async () => {
    const response = await post();
    expect(response.status).toBe(202);
    const { id } = await response.json();
    expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({
      dedupe_key: `shift-request:${id}`,
      payload: expect.objectContaining({ kind: "shift-request", source: "manual" })
    })]);
    mocks.get.mockResolvedValue({ status: "skipped", result: { reason: "shift_owner_unchanged" } });
    expect(await (await GET(new Request(`${url}?run=${id}`))).json()).toEqual({ status: "unchanged" });
  });
});
