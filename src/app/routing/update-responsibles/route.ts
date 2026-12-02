import { randomBytes, randomUUID } from "node:crypto";
import { isRoutingEnabled, isShiftRotationEnabled } from "@/lib/routing/config";
import { enqueueRoutingJobs, getManualShiftRequest } from "@/lib/routing/repository";
import { formatDisplayDate } from "@/lib/utils/datetime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow"
};

function json(status: string, code = 200) {
  return Response.json({ status }, { status: code, headers: HEADERS });
}

function renderPage(autoRun: boolean) {
  const nonce = randomBytes(18).toString("base64");
  return new Response(`<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Обновить ответственных · DveriOpt24</title>
<style nonce="${nonce}">
body{margin:0;background:#f5f5f0;color:#1f2937;font:16px/1.5 system-ui,sans-serif}
main{max-width:30rem;margin:12vh auto;padding:2rem;background:white;border:1px solid #dedfd6;border-radius:16px}
h1{margin:0 0 1rem;font-size:1.55rem;line-height:1.2}
p{margin:0 0 1.25rem}
button{box-sizing:border-box;font:inherit;border-radius:8px;padding:.6rem .9rem;color:white;background:#1b5e45;border:1px solid #1b5e45;cursor:pointer}
button:disabled{opacity:.6;cursor:wait}
@media(max-width:560px){main{margin:2rem 1rem;padding:1.4rem}}
</style>
</head>
<body data-auto-run="${autoRun}">
<main>
<h1>Обновить ответственных</h1>
<p id="status" role="status">Проверим дежурного по графику.</p>
<button id="start" type="button">Проверить график</button>
<noscript>Для запуска нужен JavaScript.</noscript>
</main>
<script nonce="${nonce}">
(() => {
const status = document.getElementById("status");
const start = document.getElementById("start");
const autoRun = document.body.dataset.autoRun === "true";
const endpoint = location.pathname;
let busy = false;

const messages = {
  queued: "Смена ответственных поставлена в очередь.",
  unchanged: "Дежурный по графику не изменился. Смена не запущена.",
  no_owner: "В графике на сегодня нет однозначно отмеченного активного дежурного.",
  expired: "Дата сменилась. Откройте ссылку заново, чтобы проверить актуальный график.",
  failed: "Не удалось проверить график или запустить смену. Попробуйте ещё раз."
};

async function launch() {
  if (busy) return;
  busy = true;
  start.disabled = true;
  status.textContent = "Проверяем дежурного по графику…";
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "X-Dveri-Shift-Action": "start" },
      mode: "same-origin"
    });
    if (!response.ok) throw Error("Start failed");
    const { id } = await response.json();
    for (let attempt = 0; attempt < 27; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 4000));
      const response = await fetch(endpoint + "?run=" + encodeURIComponent(id), { mode: "same-origin" });
      if (!response.ok) throw Error("Status failed");
      const { status: state } = await response.json();
      if (state === "waiting") continue;
      status.textContent = messages[state] || messages.failed;
      return;
    }
    status.textContent = "Запрос сохранён. Очередь продолжит проверку графика.";
  } catch {
    status.textContent = messages.failed;
  } finally {
    busy = false;
    start.disabled = false;
  }
}

start.addEventListener("click", () => void launch());

if (new URLSearchParams(location.hash.slice(1)).has("access")) {
  history.replaceState(null, "", endpoint);
} else if (autoRun) {
  void launch();
}
})();
</script>
</body>
</html>`, {
    headers: {
      ...HEADERS,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`
    }
  });
}

export async function GET(request: Request) {
  if (!isRoutingEnabled() || !isShiftRotationEnabled()) return json("disabled", 404);
  const id = new URL(request.url).searchParams.get("run");
  if (id === null) {
    const clicked = request.headers.get("sec-fetch-user") === "?1" &&
      request.headers.get("sec-fetch-mode") === "navigate" && request.headers.get("sec-fetch-dest") === "document";
    return renderPage(clicked);
  }

  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(id)) {
    return json("invalid", 400);
  }

  try {
    const run = await getManualShiftRequest(id);
    if (!run) return json("missing", 404);
    if (["pending", "processing", "retry"].includes(run.status)) return json("waiting");
    if (run.status === "processed") return json("queued");
    switch (run.result?.reason) {
      case "shift_owner_unchanged": return json("unchanged");
      case "no_duty_owner": return json("no_owner");
      case "shift_date_changed": return json("expired");
      default: return json("failed");
    }
  } catch {
    return json("unavailable", 503);
  }
}

export async function POST(request: Request) {
  if (!isRoutingEnabled() || !isShiftRotationEnabled()) return json("disabled", 404);
  if (request.headers.get("sec-fetch-site") !== "same-origin") return json("forbidden", 403);
  if (request.headers.get("x-dveri-shift-action") !== "start") return json("invalid", 400);

  const now = new Date();
  const id = randomUUID();
  try {
    await enqueueRoutingJobs([{
      dedupe_key: `shift-request:${id}`,
      payload: { kind: "shift-request", day: formatDisplayDate(now), source: "manual" },
      next_run_at: now.toISOString()
    }]);
    return Response.json({ id }, { status: 202, headers: HEADERS });
  } catch {
    return json("unavailable", 503);
  }
}
