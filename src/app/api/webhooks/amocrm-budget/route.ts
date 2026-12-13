import { parseIncomingWebhook } from "@/lib/amocrm/webhook-parser";
import { MAIN_PIPELINE_ID } from "@/lib/constants/amocrm";
import { insertWebhookEvents } from "@/lib/repositories";
import { logError } from "@/lib/log";
import { matchesSecret } from "@/lib/routing/config";
import type { JsonObject, LeadChangeEvent } from "@/lib/types";
import { sha256 } from "@/lib/utils/hash";

export const runtime = "nodejs";
export const maxDuration = 30;

function isWebhookAuthorized(request: Request): boolean {
  const secret = process.env.KPI_UPDATE_WEBHOOK_SECRET || process.env.WEBHOOK_SHARED_SECRET;
  const token = request.headers.get("x-webhook-secret") ?? new URL(request.url).searchParams.get("secret");
  return matchesSecret(token, secret) || matchesSecret(request.headers.get("authorization"), secret && `Bearer ${secret}`);
}

function toKpiUpdate(event: LeadChangeEvent): LeadChangeEvent[] {
  if (event.event_type !== "update" || (event.pipeline_id !== null && event.pipeline_id !== MAIN_PIPELINE_ID)) return [];
  const item = (event.raw_payload as JsonObject).event as JsonObject;
  const updatedAt = Number(item.updated_at ?? item.last_modified);
  if (!Number.isSafeInteger(updatedAt) || updatedAt <= 0 || updatedAt > Date.now() / 1000 + 60) return [];
  // The change is verified against the event log by the worker. No customer fields are needed here.
  return [{
    ...event,
    event_type: "kpi_update",
    raw_payload: { updatedAt },
    payload_hash: sha256(`${event.payload_hash}:kpi_update`)
  }];
}

export async function POST(request: Request) {
  try {
    if (!isWebhookAuthorized(request)) {
      return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
    }

    const parsed = await parseIncomingWebhook(request);
    const events = parsed.events.flatMap(toKpiUpdate);
    if (events.length) await insertWebhookEvents(events);

    return Response.json({
      ok: true,
      queued: events.length
    });
  } catch (error) {
    logError("KPI update webhook ingestion failed", {
      error: error instanceof Error ? error.message : "Unknown error"
    });

    return Response.json(
      {
        ok: false,
      error: "Failed to process KPI update webhook"
      },
      { status: 500 }
    );
  }
}
