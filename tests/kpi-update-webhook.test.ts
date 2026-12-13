import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/webhooks/amocrm-budget/route";
import { insertWebhookEvents } from "@/lib/repositories";

vi.mock("@/lib/repositories", () => ({ insertWebhookEvents: vi.fn() }));

function request(secret: string, body: string) {
  return new Request("https://example.test/api/webhooks/amocrm-budget?secret=" + secret, {
    method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded" }
  });
}

const change = "leads[update][0][id]=42&leads[update][0][pipeline_id]=4908391&leads[update][0][last_modified]=1797163716";
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("KPI_UPDATE_WEBHOOK_SECRET", "test-token");
  vi.stubEnv("WEBHOOK_SHARED_SECRET", "");
});
afterEach(() => vi.unstubAllEnvs());

describe("KPI update webhook", () => {
  it("requires the configured secret", async () => {
    expect((await POST(request("wrong", change))).status).toBe(401);
    vi.stubEnv("KPI_UPDATE_WEBHOOK_SECRET", "");
    expect((await POST(request("", change))).status).toBe(401);
    expect(insertWebhookEvents).not.toHaveBeenCalled();
  });

  it("queues only updates with a timestamp for the main pipeline and discards field values", async () => {
    const body = change + "&leads[update][0][name]=private&leads[update][1][id]=43&leads[update][1][updated_at]=1797163716" +
      "&leads[update][1][pipeline_id]=2&leads[update][2][id]=44&leads[status][0][id]=45";
    expect(await (await POST(request("test-token", body))).json()).toEqual({ ok: true, queued: 1 });
    const [saved] = vi.mocked(insertWebhookEvents).mock.calls[0][0];
    expect(saved).toMatchObject({ event_type: "kpi_update", lead_id: 42, pipeline_id: 4908391 });
    expect(saved.raw_payload).toEqual({ updatedAt: 1797163716 });
    await POST(request("test-token", body));
    expect(vi.mocked(insertWebhookEvents).mock.calls[1][0][0].payload_hash).toBe(saved.payload_hash);
  });
});
