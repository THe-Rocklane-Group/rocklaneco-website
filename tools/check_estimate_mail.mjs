// Local stand-in for the Apps Script mail service. Loads apps-script/Code.gs
// with fake Google services and checks who would be emailed. It does not
// contact script.google.com and it does not send mail.
//
//   node tools/check_estimate_mail.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const source = fs.readFileSync(path.join(root, "apps-script/Code.gs"), "utf8");
const OFFICE = "rocklane@rocklaneco.com";
const WHEN = "2026-12-01 4:19 PM ET";

function token(email, { verified = true, uid = "uid-1" } = {}) {
  const payload = {
    aud: "rocklane-portal",
    iss: "https://securetoken.google.com/rocklane-portal",
    exp: Math.floor(Date.now() / 1000) + 3600,
    user_id: uid,
    sub: uid,
    email,
    email_verified: verified,
  };
  return `aaa.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;
}

function doc(fields) {
  return {
    getResponseCode: () => 200,
    getContentText: () => JSON.stringify({ fields }),
  };
}
function missing() {
  return { getResponseCode: () => 404, getContentText: () => "" };
}

function harness() {
  const sent = [];
  const rows = {};
  const cache = new Map();
  const sandbox = {
    console,
    MailApp: {
      sendEmail(to, subject, text, opts) {
        sent.push({ to, subject, text, opts: opts || {} });
      },
    },
    CacheService: {
      getScriptCache() {
        return {
          get: (k) => (cache.has(k) ? cache.get(k) : null),
          put: (k, v) => cache.set(k, String(v)),
        };
      },
    },
    PropertiesService: {
      getScriptProperties() {
        const props = {
          FIREBASE_PROJECT_ID: "rocklane-portal",
          SHEET_ID: "sheet-1",
          DRIVE_ROOT_FOLDER_ID: "folder-1",
        };
        return { getProperty: (k) => props[k] || null, setProperty() {} };
      },
    },
    SpreadsheetApp: {
      openById() {
        return {
          getSheetByName(name) {
            return { appendRow: (row) => { (rows[name] = rows[name] || []).push(row); } };
          },
        };
      },
    },
    DriveApp: {
      getFolderById() {
        return {
          getFoldersByName: () => ({ hasNext: () => false }),
          createFolder: () => ({
            createFile: () => ({
              getId: () => "file1",
              getUrl: () => "https://drive.example/file1",
              setDescription() {},
            }),
          }),
        };
      },
    },
    UrlFetchApp: {
      fetch(url) {
        if (url.includes("/documents/users/")) {
          return doc({
            name: { stringValue: "Ada Owner" },
            phone: { stringValue: "317-555-0100" },
            company: { stringValue: "" },
            propertyAddress: { stringValue: "1 Main St" },
          });
        }
        if (url.includes("/documents/staff/")) {
          const email = decodeURIComponent(url.split("/documents/staff/")[1]);
          return email === "staff@rocklaneco.com" ? doc({}) : missing();
        }
        if (url.includes("/documents/jobs/job1")) {
          return doc({
            title: { stringValue: "Maple roof" },
            status: { stringValue: "estimate" },
            address: { stringValue: "100 Maple" },
            customerEmails: { arrayValue: { values: [{ stringValue: "homeowner@example.com" }] } },
          });
        }
        return missing();
      },
    },
    Utilities: {
      formatDate: () => WHEN,
      base64EncodeWebSafe: (s) => Buffer.from(String(s)).toString("base64url"),
      base64DecodeWebSafe: (s) => Buffer.from(String(s), "base64url"),
      base64Decode: (s) => (s ? new Array(2048).fill(1) : []),
      newBlob: (bytes) => ({
        getDataAsString: () => Buffer.from(bytes).toString("utf8"),
      }),
    },
    ContentService: {
      MimeType: { JSON: "application/json" },
      createTextOutput: (text) => ({ setMimeType: () => ({ getContent: () => text }) }),
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "apps-script/Code.gs" });
  return { api: sandbox, sent, rows };
}

function recipients(mail) {
  return [mail.to, mail.opts.cc, mail.opts.bcc]
    .flatMap((value) => String(value || "").split(","))
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

function assertNoJustin(mail) {
  const blob = `${mail.to}\n${mail.opts.cc || ""}\n${mail.opts.bcc || ""}`.toLowerCase();
  assert.equal(blob.includes("justin.reddick@"), false, "justin.reddick@ is a recipient");
}

const estimate = {
  action: "estimate",
  name: "Pat Homeowner",
  email: "PAT@Example.com",
  phone: "(317) 555-0199",
  address: "100 Test Lane, Indianapolis, IN 46239",
  project: "Roof replacement",
  details: "Leak over the kitchen.",
  website: "",
  elapsedMs: 5000,
};
const estimateBody = [
  "New estimate request from rocklaneco.com",
  "",
  "Name: Pat Homeowner",
  "Email: pat@example.com",
  "Phone: (317) 555-0199",
  "Property: 100 Test Lane, Indianapolis, IN 46239",
  "Project: Roof replacement",
  "",
  "Leak over the kitchen.",
  "",
  `Received ${WHEN}. Reply to this email to answer the customer.`,
].join("\n");

{
  const { api, sent, rows } = harness();
  const out = api.doPost({ postData: { contents: JSON.stringify(estimate) } });
  assert.deepEqual(JSON.parse(out.getContent()), { ok: true });
  assert.equal(sent.length, 1, "estimate must send exactly one email");
  const mail = sent[0];
  assert.deepEqual(recipients(mail), [OFFICE]);
  assert.equal(mail.subject, "Estimate request: Pat Homeowner — Roof replacement");
  assert.equal(mail.text, estimateBody);
  assert.equal(mail.opts.name, "Rocklane Co.");
  assert.equal(mail.opts.replyTo, "pat@example.com");
  assert.equal(mail.opts.cc, undefined);
  assert.equal(mail.opts.bcc, undefined);
  assert.equal(mail.opts.noReply, undefined);
  assert.equal(mail.opts.from, undefined);
  assertNoJustin(mail);
  assert.equal(rows["Estimate requests"].length, 1);
  // The row array is created inside the Apps Script sandbox, so compare JSON.
  assert.equal(JSON.stringify(rows["Estimate requests"][0].slice(1, 6)), JSON.stringify([
    "Pat Homeowner", "pat@example.com", "(317) 555-0199",
    "100 Test Lane, Indianapolis, IN 46239", "Roof replacement",
  ]));
}

for (const blocked of [
  { ...estimate, website: "https://spam.example" },
  { ...estimate, elapsedMs: 2999 },
]) {
  const { api, sent, rows } = harness();
  const out = api.estimate_(blocked);
  assert.equal(JSON.stringify(out), JSON.stringify({ ok: true }));
  assert.equal(sent.length, 0);
  assert.equal(rows["Estimate requests"], undefined);
}

{
  const { api, sent } = harness();
  assert.throws(() => api.estimate_({ ...estimate, email: "not-an-email" }), /name, email, phone/);
  assert.equal(sent.length, 0);
}

{
  const { api, sent, rows } = harness();
  const out = api.signup_({ idToken: token("Ada@Example.com") });
  assert.equal(JSON.stringify(out), JSON.stringify({ ok: true }));
  assert.equal(sent.length, 1, "signup must send exactly one email");
  const mail = sent[0];
  assert.deepEqual(recipients(mail), [OFFICE]);
  assert.equal(mail.subject, "Portal account request: Ada Owner");
  assert.equal(mail.text, [
    "A customer created a portal account on rocklaneco.com.",
    "",
    "Name: Ada Owner",
    "Email: ada@example.com",
    "Phone: 317-555-0100",
    "Company/HOA: —",
    "Property: 1 Main St",
    "",
    "Approval is automatic: if this email is already listed on their job, they can see it as soon as " +
      "they verify their email. If not, open the staff page and add ada@example.com to their job:",
    "https://rocklaneco.com/portal/staff",
  ].join("\n"));
  assert.equal(mail.opts.replyTo, "ada@example.com");
  assert.equal(mail.opts.cc, undefined);
  assert.equal(mail.opts.bcc, undefined);
  assertNoJustin(mail);
  assert.equal(rows["Portal accounts"].length, 1);
}

{
  const { api, sent } = harness();
  const out = api.upload_({
    idToken: token("homeowner@example.com", { uid: "uid-home" }),
    jobId: "job1",
    name: "kitchen.jpg",
    mimeType: "image/jpeg",
    data: "abc",
  });
  assert.equal(out.ok, true);
  assert.equal(sent.length, 1);
  const mail = sent[0];
  assert.deepEqual(recipients(mail), [OFFICE]);
  assert.equal(mail.subject, "New customer upload: Maple roof");
  assert.match(mail.text, /homeowner@example.com uploaded "kitchen.jpg"/);
  assert.equal(mail.opts.replyTo, undefined);
  assert.equal(mail.opts.cc, undefined);
  assert.equal(mail.opts.bcc, undefined);
  assertNoJustin(mail);
}

{
  const { api, sent } = harness();
  const out = api.upload_({
    idToken: token("staff@rocklaneco.com", { uid: "uid-staff" }),
    jobId: "job1",
    name: "crew.jpg",
    mimeType: "image/jpeg",
    data: "abc",
  });
  assert.equal(out.ok, true);
  assert.equal(out.byStaff, true);
  assert.equal(sent.length, 0, "a staff upload must not email anyone");
}

{
  const { api, sent } = harness();
  const out = api.notify_({ idToken: token("staff@rocklaneco.com", { uid: "uid-staff" }), jobId: "job1", kind: "update" });
  assert.equal(JSON.stringify(out), JSON.stringify({ ok: true, sent: 1 }));
  assert.equal(sent.length, 1);
  const mail = sent[0];
  assert.deepEqual(recipients(mail), ["homeowner@example.com"]);
  assert.equal(mail.opts.replyTo, OFFICE);
  assert.equal(mail.subject, "Project update: Maple roof — Estimate");
  assert.equal(mail.opts.cc, undefined);
  assert.equal(mail.opts.bcc, undefined);
  assertNoJustin(mail);
}

assert.doesNotMatch(source, /We received your estimate request/);
assert.doesNotMatch(source, /send_\(\s*r\.email/);
assert.doesNotMatch(source, /send_\(\s*user\.email/);
assert.doesNotMatch(source, /justin\.reddick@/i);
assert.doesNotMatch(source, /\b(?:cc|bcc)\s*:/);

const success = "Thank you. We received your request. Our team will contact you within one business day.";
for (const file of ["js/estimate.js", "tools/build_site.py"]) {
  const text = fs.readFileSync(path.join(root, file), "utf8");
  assert.equal(text.includes(success), true, file);
  assert.equal(text.includes("emailed you a confirmation"), false, file);
}
const estimateJs = fs.readFileSync(path.join(root, "js/estimate.js"), "utf8");
assert.equal(estimateJs.match(/gtag\("event", "generate_lead"\)/g).length, 1);

console.log("check_estimate_mail: office notices unchanged, no submitter auto-reply");
