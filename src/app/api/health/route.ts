export const dynamic = "force-dynamic";

export function GET() {
  return Response.json({
    status: "ok", kpiRulesVersion: 7, routingRulesVersion: 1,
    managerAuditEnabled: Boolean(process.env.GOOGLE_MANAGER_AUDIT_FROM?.trim())
  });
}
