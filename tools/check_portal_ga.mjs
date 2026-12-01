// Runtime proof that portal GA4 hits do not carry URL tokens, job ids, or form events.
//
// Uses the system Chrome (headless) against a local build of this repository.
// Collect hosts are pointed at 127.0.0.1 so nothing is delivered to the GA property.
// The browser still attempts the requests; this script records each URL and POST body.
//
// Run from the repo root, after `python3 tools/build_site.py`:
//   node tools/check_portal_ga.mjs
// Optional: --out /opt/cursor/artifacts   (default)
//           CHROME_PATH=/path/to/google-chrome
//
// Exit 0 only when real requests were captured and none of them contain the
// forbidden tokens. If gtag.js never loads, the script says so and exits 1.
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const PORT = 8877;
const DEBUG_PORT = 9333;
const outDir = process.argv.includes("--out")
  ? process.argv[process.argv.indexOf("--out") + 1]
  : "/opt/cursor/artifacts";
const CHROME = process.env.CHROME_PATH || "/usr/bin/google-chrome";

const FORBIDDEN = ["TEST", "a%40b.com", "a@b.com", "JOB123", "form_start", "form_submit", "oobCode"];

function contentType(file) {
  if (file.endsWith(".js")) return "text/javascript";
  if (file.endsWith(".css")) return "text/css";
  if (file.endsWith(".svg")) return "image/svg+xml";
  if (file.endsWith(".png")) return "image/png";
  if (file.endsWith(".jpg") || file.endsWith(".jpeg")) return "image/jpeg";
  if (file.endsWith(".webp")) return "image/webp";
  if (file.endsWith(".xml")) return "application/xml";
  if (file.endsWith(".txt")) return "text/plain";
  return "text/html";
}

function fileFor(urlPath) {
  let rel = decodeURIComponent(urlPath);
  if (rel === "/portal" || rel === "/portal/") rel = "/portal/index.html";
  else if (rel === "/portal/staff" || rel === "/portal/staff/") rel = "/portal/staff.html";
  else if (rel.endsWith("/")) rel += "index.html";
  const file = path.normalize(path.join(ROOT, rel));
  if (!file.startsWith(ROOT)) return null;
  if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
  if (fs.existsSync(file + ".html")) return file + ".html";
  return null;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const file = fileFor(url.pathname);
  if (!file) { res.writeHead(404); res.end("missing"); return; }
  res.writeHead(200, { "content-type": contentType(file) + "; charset=utf-8", "cache-control": "no-store" });
  fs.createReadStream(file).pipe(res);
});
server.listen(PORT, "127.0.0.1");
await once(server, "listening");
fs.rmSync("/tmp/chrome-portal-ga-check", { recursive: true, force: true });

const chrome = spawn(CHROME, [
  "--headless=new",
  "--disable-gpu",
  "--no-sandbox",
  "--disable-dev-shm-usage",
  "--window-size=1280,900",
  "--host-resolver-rules=" + [
    "MAP www.google-analytics.com 127.0.0.1",
    "MAP region1.google-analytics.com 127.0.0.1",
    "MAP analytics.google.com 127.0.0.1",
    "MAP region1.analytics.google.com 127.0.0.1",
    "MAP www.analytics.google.com 127.0.0.1",
  ].join(", "),
  "--user-data-dir=/tmp/chrome-portal-ga-check",
  `--remote-debugging-port=${DEBUG_PORT}`,
  "about:blank",
], { stdio: ["ignore", "ignore", "ignore"] });

const hits = [];
let browser;

function tracked(url) {
  try {
    const host = new URL(url).hostname;
    return /(^|\.)google-analytics\.com$/i.test(host)
      || /(^|\.)analytics\.google\.com$/i.test(host)
      || /(^|\.)googletagmanager\.com$/i.test(host);
  } catch (e) { return false; }
}

function queryStringPageUrls(text) {
  const found = [];
  const re = /https?:\/\/[^&\s"'<>]*/gi;
  for (const source of [text, safeDecode(text)]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(source))) {
      const u = m[0];
      let host = "";
      try { host = new URL(u).hostname; } catch (e) { continue; }
      const analytics = /(^|\.)google-analytics\.com$/i.test(host)
        || /(^|\.)analytics\.google\.com$/i.test(host)
        || /(^|\.)googletagmanager\.com$/i.test(host);
      if (!analytics && (u.includes("?") || u.includes("#"))) found.push(u);
    }
  }
  return found;
}

function safeDecode(text) {
  try { return decodeURIComponent(text); } catch (e) { return text; }
}

function problemsIn(text) {
  const problems = [];
  const raw = text || "";
  const decoded = safeDecode(raw);
  for (const token of FORBIDDEN) {
    if (raw.includes(token) || decoded.includes(token)) problems.push("contains " + token);
  }
  for (const u of queryStringPageUrls(raw)) problems.push("query-string URL " + u.slice(0, 180));
  return problems;
}

async function connect() {
  for (let i = 0; i < 50; i++) {
    try {
      const ver = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      if (!ver.ok) throw new Error("version");
      const created = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?about:blank`, { method: "PUT" });
      if (!created.ok) throw new Error("new " + created.status);
      const list = await created.json();
      const ws = new WebSocket(list.webSocketDebuggerUrl);
      await once(ws, "open");
      let id = 0;
      const pending = new Map();
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.method === "Network.requestWillBeSent" && tracked(msg.params.request.url)) {
          const r = msg.params.request;
          hits.push({
            method: r.method || "GET",
            url: r.url,
            postData: r.postData || "",
          });
        }
        if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
      });
      const send = (method, params = {}) => new Promise((resolve) => {
        const msgId = ++id;
        pending.set(msgId, resolve);
        ws.send(JSON.stringify({ id: msgId, method, params }));
      });
      await send("Network.enable");
      await send("Page.enable");
      await send("Runtime.enable");
      return { ws, send };
    } catch (e) {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw new Error("Chrome did not open a debugging port");
}

async function evalJs(expression) {
  const res = await browser.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res.result.exceptionDetails) {
    throw new Error(res.result.exceptionDetails.text || "evaluate failed");
  }
  return res.result.result.value;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

const customerUrl = `http://127.0.0.1:${PORT}/portal?oobCode=TEST&e=a%40b.com#JOB123`;
const staffUrl = `http://127.0.0.1:${PORT}/portal/staff`;

try {
  browser = await connect();
  await browser.send("Page.navigate", { url: customerUrl });
  await sleep(2500);
  const shot = await browser.send("Page.captureScreenshot", { format: "png" });
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "portal-ga-customer.png"), Buffer.from(shot.result.data, "base64"));

  const pageState = await evalJs(`(() => ({
    href: location.href,
    title: document.title,
    gtag: typeof gtag,
    email: !!document.querySelector('#si-email'),
    tel: !!document.querySelector('a[href^="tel:"]')
  }))()`);
  console.log("customer page", JSON.stringify(pageState));

  const customerAct = await evalJs(`(() => {
    try {
      const email = document.querySelector('#si-email');
      const pass = document.querySelector('#si-pass');
      const form = document.querySelector('#f-signin');
      if (!email || !form) return 'no-form';
      email.focus();
      email.value = 'a@b.com';
      email.dispatchEvent(new Event('input', { bubbles: true }));
      email.dispatchEvent(new Event('change', { bubbles: true }));
      if (pass) { pass.focus(); pass.value = 'not-a-real-password'; }
      if (form.requestSubmit) form.requestSubmit();
      else form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      const tel = document.querySelector('a[href^="tel:"]');
      if (tel) tel.click();
      return 'interacted';
    } catch (err) { return 'customer-error ' + err; }
  })()`);
  console.log("customer act", customerAct);
  await sleep(2000);

  await browser.send("Page.navigate", { url: staffUrl });
  await sleep(2000);
  const staffShot = await browser.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(outDir, "portal-ga-staff.png"), Buffer.from(staffShot.result.data, "base64"));
  const staffAct = await evalJs(`(() => {
    try {
      const email = document.querySelector('#st-email');
      const pass = document.querySelector('#st-pass');
      const form = document.querySelector('#f-signin');
      if (!email || !form) return 'no-staff-form';
      email.focus();
      email.value = 'a@b.com';
      email.dispatchEvent(new Event('input', { bubbles: true }));
      if (pass) pass.value = 'not-a-real-password';
      if (form.requestSubmit) form.requestSubmit();
      const tel = document.querySelector('a[href^="tel:"]');
      if (tel) tel.click();
      return 'staff-interacted';
    } catch (err) { return 'staff-error ' + err; }
  })()`);
  console.log("staff act", staffAct);
  await sleep(2000);

  const probe = await evalJs(`(async () => {
    const dirty = 'http://127.0.0.1/portal/?oobCode=TEST&e=a@b.com#JOB123';
    const lines = [
      'en=form_start&ep.form_destination=' + encodeURIComponent(dirty),
      'en=form_submit&ep.form_destination=' + encodeURIComponent('https://rocklaneco.com/portal/?oobCode=TEST#JOB123'),
      'en=click&ep.probe=body&ep.link_url=' + encodeURIComponent('https://example.com/quote.pdf?oobCode=TEST#JOB123'),
      'en=file_download&ep.probe=body&ep.link_url=' + encodeURIComponent('https://example.com/files/plan.pdf?e=a@b.com')
    ].join('\\n');
    const url = 'https://www.google-analytics.com/g/collect?v=2&tid=G-DRVFEMV3E4&en=form_start&ep.form_destination=' + encodeURIComponent(dirty);
    const notes = [];
    try { await fetch(url, { method: 'POST', keepalive: true, body: lines }); notes.push('fetch-string:sent'); }
    catch (err) { notes.push('fetch-string:' + err); }
    try {
      await fetch(new Request('https://www.google-analytics.com/g/collect?v=2&tid=G-DRVFEMV3E4', {
        method: 'POST', keepalive: true,
        body: 'en=form_submit&ep.probe=request&ep.form_destination=' + encodeURIComponent(dirty) + '\\nen=click&ep.probe=request&ep.link_url=' + encodeURIComponent('https://example.com/a.pdf?oobCode=TEST#JOB123')
      }));
      notes.push('fetch-request:sent');
    } catch (err) { notes.push('fetch-request:' + err); }
    try {
      const ok = navigator.sendBeacon('https://www.google-analytics.com/g/collect?v=2&tid=G-DRVFEMV3E4',
        'en=form_start&ep.probe=beacon&ep.link_url=' + encodeURIComponent(dirty) + '\\r\\nen=file_download&ep.probe=beacon&ep.link_url=' + encodeURIComponent('https://example.com/spec.pdf?e=a@b.com#JOB123'));
      notes.push('beacon:' + ok);
    } catch (err) { notes.push('beacon:' + err); }
    return notes.join('; ');
  })()`);
  console.log("probes", probe);
  await sleep(1500);
} catch (err) {
  console.error("FAIL", err && err.stack || err);
  process.exitCode = 1;
} finally {
  chrome.kill("SIGKILL");
  server.close();
}

const gtagLoaded = hits.some((h) => /googletagmanager\.com\/gtag\/js/.test(h.url));
const collects = hits.filter((h) => /\/collect/.test(h.url) || /\/g\/collect/.test(h.url));
const findings = [];
for (const hit of hits) {
  const blob = hit.method + " " + hit.url + "\n" + hit.postData;
  const issues = problemsIn(blob);
  if (issues.length) findings.push({ url: hit.url.slice(0, 240), postData: hit.postData.slice(0, 500), issues });
}

function seen(text) {
  const plus = text.replace(/ /g, "+");
  const enc = text.replace(/ /g, "%20");
  return hits.some((h) => {
    const blob = safeDecode(h.url + "\n" + h.postData).replace(/\+/g, " ");
    const raw = h.url + "\n" + h.postData;
    return blob.includes(text) || raw.includes(text) || raw.includes(plus) || raw.includes(enc);
  });
}
const summary = {
  gtagJsLoaded: gtagLoaded,
  trackedRequests: hits.length,
  collectRequests: collects.length,
  customerTitleSeen: seen("Customer Portal"),
  staffTitleSeen: seen("Staff Portal"),
  phoneClickSeen: seen("phone_click"),
  probeBodySeen: seen("ep.probe=body"),
  probeRequestSeen: seen("ep.probe=request"),
  probeBeaconSeen: seen("ep.probe=beacon"),
  violations: findings.length,
};

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "portal-ga-requests.json"), JSON.stringify({ summary, hits }, null, 2));
const har = {
  log: {
    version: "1.2",
    creator: { name: "check_portal_ga.mjs", version: "1" },
    entries: hits.map((h) => ({
      startedDateTime: new Date().toISOString(),
      request: {
        method: h.method,
        url: h.url,
        postData: { mimeType: "text/plain", text: h.postData },
      },
      response: { status: 0, statusText: "blocked-local" },
    })),
  },
};
fs.writeFileSync(path.join(outDir, "portal-ga.har"), JSON.stringify(har, null, 2));

console.log("summary", JSON.stringify(summary, null, 2));
if (findings.length) {
  console.log("VIOLATIONS");
  for (const f of findings) console.log(JSON.stringify(f, null, 2));
}
if (!gtagLoaded) {
  console.error("FAIL gtag.js did not load from googletagmanager.com. No collect body was invented.");
  process.exitCode = 1;
} else if (!collects.length) {
  console.error("FAIL gtag.js loaded but no collect request was captured.");
  process.exitCode = 1;
} else if (findings.length || !summary.customerTitleSeen || !summary.staffTitleSeen || !summary.phoneClickSeen || !summary.probeBodySeen || !summary.probeRequestSeen || !summary.probeBeaconSeen) {
  console.error("FAIL captured traffic is missing an expected hit or still contains a forbidden value.");
  process.exitCode = 1;
} else {
  console.log("OK portal GA requests are sanitized");
}
console.log("artifacts", outDir);
