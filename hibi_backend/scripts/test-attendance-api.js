#!/usr/bin/env node
/**
 * Verification for the public attendance statistics API.
 *
 * Runs against a LIVE server. It proves the gate turns the wrong key away,
 * which is the case that is easy to skip and the only one that matters.
 *
 *   ATTENDANCE_API_KEY=... node scripts/test-attendance-api.js
 *   BASE_URL=https://hibi.technicalhub.io node scripts/test-attendance-api.js
 *
 * The key is read from the environment and NEVER printed -- only its length.
 *
 * Optional:
 *   TEST_BEARER_TOKEN=<a real employee JWT>   also checks that signed-in
 *                                             access is unchanged.
 */

const axios = require("axios");
require("dotenv").config();

const BASE_URL = (process.env.BASE_URL || "http://127.0.0.1:3001").replace(/\/$/, "");
const RATE_LIMIT_WINDOW_SECONDS = 62;
const KEY = String(process.env.ATTENDANCE_API_KEY || "");
const BEARER = String(process.env.TEST_BEARER_TOKEN || "");

const today = new Date().toISOString().split("T")[0];
const month = today.slice(0, 7);
const year = today.slice(0, 4);
const monthStart = `${month}-01`;

/** Every endpoint on the allowlist, with valid parameters. */
const PUBLIC_ENDPOINTS = [
  ["GET", "/api/attendance/stats/headcount", {}],
  ["GET", "/api/attendance/stats/today", {}],
  ["GET", "/api/attendance/stats/today", { date: today }],
  ["GET", "/api/attendance/stats/status-summary", { from: monthStart, to: today }],
  ["GET", "/api/attendance/stats/monthly", { month }],
  ["GET", "/api/attendance/stats/yearly", { year }],
  ["GET", "/api/attendance/stats/range", { from: monthStart, to: today }],
  ["GET", "/api/attendance/stats/departments", { from: monthStart, to: today }],
  // /late is not exposed; see PUBLIC_ATTENDANCE_ROUTES.
];

/**
 * Routes that must stay shut to a key-holder: anything carrying pay or
 * personal data, plus any stats route deliberately left off the allowlist.
 */
const MUST_STAY_SHUT = [
  ["GET", "/api/attendance/stats/late", { from: monthStart, to: today }],
  ["POST", "/api/attendence-reports/get-attendence-report", { startDate: monthStart, endDate: today }],
  ["POST", "/api/pay-slips/get-payslips", {}],
  ["POST", "/api/employee-bank-details/get-bank-details", {}],
];

const results = [];
let failures = 0;

const call = async (method, path, params = {}, headers = {}) => {
  try {
    return await axios({
      method,
      url: `${BASE_URL}${path}`,
      params: method === "GET" ? params : undefined,
      data: method === "GET" ? undefined : params,
      headers,
      timeout: 30000,
      validateStatus: () => true,
    });
  } catch (err) {
    return { status: 0, data: { message: err.code || err.message } };
  }
};

const check = (name, expected, actual, note = "") => {
  const ok = Array.isArray(expected)
    ? expected.includes(actual)
    : actual === expected;
  if (!ok) failures += 1;
  results.push({
    Case: name,
    Expected: Array.isArray(expected) ? expected.join(" or ") : expected,
    Actual: actual,
    Result: ok ? "PASS" : "FAIL",
    Note: note,
  });
};

const describe = (path, params) => {
  const q = new URLSearchParams(params).toString();
  return q ? `${path}?${q}` : path;
};

/**
 * The gate rate-limits the public branch at 60 requests/minute per IP, and
 * EVERY anonymous request counts -- including the 401s and 400s this script
 * fires deliberately. Without a pause the later phases would come back 429
 * and look like failures. Waiting out the window keeps each phase honest;
 * the burst at the end is where rate limiting is actually tested.
 */
const cooldown = async (why) => {
  process.stdout.write(
    `\n  waiting ${RATE_LIMIT_WINDOW_SECONDS}s for the rate-limit window to clear (${why})`
  );
  for (let i = 0; i < RATE_LIMIT_WINDOW_SECONDS; i += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    if (i % 10 === 9) process.stdout.write(".");
  }
  process.stdout.write(" done\n");
};

(async () => {
  console.log(`\nTarget : ${BASE_URL}`);
  console.log(
    `Key    : ${KEY ? `set, ${KEY.length} characters` : "NOT SET in this environment"}`
  );
  console.log(`Bearer : ${BEARER ? "supplied" : "not supplied (signed-in checks skipped)"}\n`);

  if (!KEY) {
    console.error(
      "ATTENDANCE_API_KEY is not set here, so the positive cases cannot run.\n" +
        "Set it in this shell's environment (or the backend .env) and run again.\n"
    );
    process.exit(1);
  }

  const wrongKey = "x".repeat(KEY.length);
  const truncatedKey = KEY.slice(0, -1);

  // ── 1. no key at all ─────────────────────────────────────────────
  for (const [method, path, params] of PUBLIC_ENDPOINTS) {
    const res = await call(method, path, params);
    check(`no key -> ${describe(path, params)}`, 401, res.status);
  }

  // ── 2. a wrong key of the same length ────────────────────────────
  for (const [method, path, params] of PUBLIC_ENDPOINTS) {
    const res = await call(method, path, params, { "x-api-key": wrongKey });
    check(`wrong key -> ${describe(path, params)}`, 401, res.status);
  }

  // ── 3. the key with its last character removed (catches a prefix compare) ──
  for (const [method, path, params] of PUBLIC_ENDPOINTS) {
    const res = await call(method, path, params, { "x-api-key": truncatedKey });
    check(`truncated key -> ${describe(path, params)}`, 401, res.status);
  }

  // ── 4. an empty x-api-key header ─────────────────────────────────
  for (const [method, path, params] of PUBLIC_ENDPOINTS) {
    const res = await call(method, path, params, { "x-api-key": "" });
    check(`empty key -> ${describe(path, params)}`, 401, res.status);
  }

  await cooldown("36 rejection cases fired");

  // ── 5. the right key ─────────────────────────────────────────────
  for (const [method, path, params] of PUBLIC_ENDPOINTS) {
    const res = await call(method, path, params, { "x-api-key": KEY });
    const note =
      res.status === 503
        ? `503 ${res.data?.code || ""} - is the server restarted, and is the org pinned?`
        : "";
    check(`right key -> ${describe(path, params)}`, 200, res.status, note);
  }

  // ── 6. unexposed + pay-adjacent routes stay shut, key or no key ──
  for (const [method, path, params] of MUST_STAY_SHUT) {
    const without = await call(method, path, params);
    check(`not exposed, no key -> ${path}`, [401, 404], without.status);

    const withKey = await call(method, path, params, { "x-api-key": KEY });
    check(
      `not exposed, WITH key -> ${path}`,
      [401, 404],
      withKey.status,
      withKey.status === 200 ? "LEAK: on the allowlist and must be removed" : ""
    );
  }

  // ── 7. parameter validation, including an object injected via qs ──
  const injectionCases = [
    ["/api/attendance/stats/monthly", { "month[$ne]": "" }, "object in 'month'"],
    ["/api/attendance/stats/monthly", { month: "2026-13" }, "month 13"],
    ["/api/attendance/stats/today", { date: "2026-02-30" }, "30 February"],
    ["/api/attendance/stats/today", { date: "not-a-date" }, "garbage date"],
    ["/api/attendance/stats/range", { from: "2020-01-01", to: "2026-12-31" }, "range over the cap"],
    ["/api/attendance/stats/range", { from: today, to: monthStart }, "from after to"],
    ["/api/attendance/stats/yearly", { year: "20xx" }, "non-numeric year"],
  ];
  for (const [path, params, label] of injectionCases) {
    const res = await call("GET", path, params, { "x-api-key": KEY });
    check(`bad parameter (${label}) -> ${path}`, 400, res.status);
  }

  // ── 8. the trailing-space oddity, asserted as the real behaviour ──
  // HTTP allows optional whitespace around a header value and the parser
  // strips it (RFC 7230), so a key pasted with a stray space still works.
  // This is not a hole; it is documented so nobody mistakes it for one.
  {
    const res = await call("GET", "/api/attendance/stats/headcount", {}, {
      "x-api-key": `${KEY} `,
    });
    check(
      "key with a trailing space -> accepted (RFC 7230 strips it)",
      200,
      res.status
    );
  }

  await cooldown("23 more cases fired; the burst below needs a clean window");

  // ── 9. rate limiting ─────────────────────────────────────────────
  {
    const burst = await Promise.all(
      Array.from({ length: 70 }, () =>
        call("GET", "/api/attendance/stats/headcount", {}, { "x-api-key": KEY })
      )
    );
    const limited = burst.filter((r) => r.status === 429).length;
    check(
      "70 requests in one burst -> some are rate limited",
      true,
      limited > 0,
      `${limited} of 70 returned 429`
    );
  }

  // ── 10. signed-in access is unchanged ────────────────────────────
  if (BEARER) {
    const auth = { Authorization: `Bearer ${BEARER}` };

    const pub = await call("GET", "/api/attendance/stats/headcount", {}, auth);
    check("signed-in -> public stats route", 200, pub.status);

    const priv = await call(
      "POST",
      "/api/attendance/get-attended-employee-count",
      { fromDate: monthStart, toDate: today },
      auth
    );
    check("signed-in -> existing private route", [200, 403], priv.status);

    const pay = await call(
      "POST",
      "/api/attendence-reports/get-attendence-report",
      { startDate: monthStart, endDate: today },
      auth
    );
    check("signed-in -> pay-adjacent route still works", [200, 403, 404], pay.status);
  }

  // ── report ───────────────────────────────────────────────────────
  console.log(`${results.length} checks\n`);
  console.table(results);

  const failed = results.filter((r) => r.Result === "FAIL");
  if (failed.length) {
    console.error(`\n${failed.length} FAILED. Do not hand over the key.\n`);
    process.exit(1);
  }
  console.log("\nAll checks passed.\n");
  process.exit(0);
})();
