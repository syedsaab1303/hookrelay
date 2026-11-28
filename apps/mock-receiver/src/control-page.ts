/**
 * The mock receiver's control page: plain HTML and a few lines of JavaScript (no React, BUILD_SPEC 8.3).
 * It polls the control API every 2 s. Every value from a request is written with textContent, never as
 * HTML, because webhook bodies are data from somewhere else.
 */
export const CONTROL_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>HookRelay mock receiver</title>
<style>
  :root { --bg:#fafafa; --fg:#1f2328; --muted:#656d76; --line:#d0d7de; --ok:#1a7f37; --bad:#cf222e; --warn:#9a6700; }
  @media (prefers-color-scheme: dark) { :root { --bg:#0d1117; --fg:#e6edf3; --muted:#8d96a0; --line:#30363d; --ok:#3fb950; --bad:#f85149; --warn:#d29922; } }
  body { margin:0; padding:16px; background:var(--bg); color:var(--fg); font:14px/1.45 system-ui, sans-serif; }
  h1 { font-size:18px; margin:0 0 4px; } h2 { font-size:15px; margin:24px 0 8px; }
  p.muted, .muted { color:var(--muted); }
  table { border-collapse:collapse; width:100%; font-size:13px; }
  th, td { text-align:left; padding:6px 8px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { color:var(--muted); font-weight:600; }
  code, .mono { font-family:ui-monospace, Consolas, monospace; font-size:12px; }
  .ok { color:var(--ok); font-weight:600; } .bad { color:var(--bad); font-weight:600; } .warn { color:var(--warn); }
  form { display:flex; flex-wrap:wrap; gap:8px; align-items:end; }
  label { display:flex; flex-direction:column; gap:2px; font-size:12px; color:var(--muted); }
  input, select, button { font:inherit; padding:5px 8px; border:1px solid var(--line); border-radius:6px; background:transparent; color:var(--fg); }
  input[name=secret] { width:28em; max-width:100%; }
  button { cursor:pointer; }
  .wrap { overflow-x:auto; }
</style>
</head>
<body>
<h1>HookRelay mock receiver</h1>
<p class="muted">Plays a customer's endpoint: verifies signatures, dedupes by <code>webhook-id</code>, answers by mode.
Point an endpoint at <code>http://127.0.0.1:4000/hook/&lt;name&gt;</code>.</p>

<h2>Configure a hook</h2>
<form id="configure">
  <label>Hook name <input name="name" required pattern="[A-Za-z0-9_-]{1,64}" placeholder="alpha"></label>
  <label>Mode
    <select name="mode">
      <option value="ok">ok</option>
      <option value="latency">latency (ms)</option>
      <option value="fail_500">fail_500</option>
      <option value="fail_first_n">fail_first_n (n)</option>
      <option value="timeout">timeout</option>
      <option value="status">status (code)</option>
      <option value="rate_limit_429">rate_limit_429 (retry_after s)</option>
      <option value="redirect_302">redirect_302 (to URL)</option>
      <option value="flaky">flaky (p, 0..1)</option>
      <option value="bad_signature_reject">bad_signature_reject</option>
      <option value="injection_body">injection_body</option>
    </select>
  </label>
  <label>Parameter <input name="param" placeholder="see mode"></label>
  <label>Signing secret (optional) <input name="secret" placeholder="whsec_... (leave empty to keep)"></label>
  <button type="submit">Save</button>
  <span id="status" class="muted"></span>
</form>

<h2>Hooks</h2>
<div class="wrap"><table>
  <thead><tr><th>Name</th><th>Mode</th><th>Secret</th><th>Received</th><th>Processed ids</th></tr></thead>
  <tbody id="hooks"></tbody>
</table></div>

<h2>Recent requests <button id="clear" type="button">Clear all</button></h2>
<div class="wrap"><table>
  <thead><tr><th>#</th><th>Time</th><th>Hook</th><th>webhook-id</th><th>Attempt</th><th>Event</th>
  <th>Signature</th><th>Duplicate</th><th>Mode</th><th>Answer</th><th>Body</th></tr></thead>
  <tbody id="requests"></tbody>
</table></div>

<script>
const PARAM = { latency: 'ms', fail_first_n: 'n', status: 'code', rate_limit_429: 'retry_after', redirect_302: 'to', flaky: 'p' };

function cell(row, text, cls) {
  const td = document.createElement('td');
  td.textContent = text == null ? '' : String(text);
  if (cls) td.className = cls;
  row.appendChild(td);
}

function modeText(mode) {
  const key = PARAM[mode.type];
  return key ? mode.type + '(' + mode[key] + ')' : mode.type;
}

async function refresh() {
  try {
    const [hooks, requests] = await Promise.all([
      fetch('/control/hooks').then((r) => r.json()),
      fetch('/control/requests?limit=100').then((r) => r.json()),
    ]);
    const hb = document.getElementById('hooks');
    hb.replaceChildren();
    for (const h of hooks.hooks) {
      const tr = document.createElement('tr');
      cell(tr, h.name, 'mono'); cell(tr, modeText(h.mode)); cell(tr, h.has_secret ? 'set' : 'none', h.has_secret ? 'ok' : 'warn');
      cell(tr, h.received); cell(tr, h.processed);
      hb.appendChild(tr);
    }
    const rb = document.getElementById('requests');
    rb.replaceChildren();
    for (const r of requests.requests) {
      const tr = document.createElement('tr');
      cell(tr, r.seq); cell(tr, r.received_at.slice(11, 23)); cell(tr, r.name, 'mono'); cell(tr, r.webhook_id, 'mono');
      cell(tr, r.attempt); cell(tr, r.event_type);
      cell(tr, r.verification, r.verification === 'ok' ? 'ok' : r.verification === 'no_secret' ? 'warn' : 'bad');
      cell(tr, r.deduplicated ? 'deduped' : r.seen_before ? 'seen before' : '', r.seen_before ? 'warn' : '');
      cell(tr, r.mode);
      cell(tr, r.response_status == null ? 'none' : r.response_status + (r.sender_gone ? ' (sender gone)' : ''),
        r.response_status != null && r.response_status < 300 ? 'ok' : 'bad');
      cell(tr, r.body_preview, 'mono');
      rb.appendChild(tr);
    }
  } catch (err) {
    document.getElementById('status').textContent = 'refresh failed: ' + err;
  }
}

document.getElementById('configure').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const type = f.get('mode');
  const mode = { type };
  const key = PARAM[type];
  if (key) mode[key] = key === 'to' ? f.get('param') : Number(f.get('param'));
  const body = { mode };
  if (f.get('secret')) body.secret = f.get('secret');
  const res = await fetch('/control/hooks/' + encodeURIComponent(f.get('name')), {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  document.getElementById('status').textContent = res.ok ? 'saved' : 'error: ' + (await res.text());
  refresh();
});

document.getElementById('clear').addEventListener('click', async () => {
  await fetch('/control', { method: 'DELETE' });
  refresh();
});

refresh();
setInterval(refresh, 2000);
</script>
</body>
</html>
`;
