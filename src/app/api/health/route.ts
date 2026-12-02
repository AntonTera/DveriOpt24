export const dynamic = "force-dynamic";

export function GET() {
  return Response.json({ status: "ok", kpiRulesVersion: 5, routingRulesVersion: 1 });
}
