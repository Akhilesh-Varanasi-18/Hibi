const crypto = require("crypto");
const mongoose = require("mongoose");

const verifyUser = require("./verifyUser");
const { COOKIE_NAME } = require("./setToken");
const organizationSchema = require("../models/organizationSchema");
const { getISTDateAndTime } = require("../utils/timeFunction");

const ObjectId = mongoose.Types.ObjectId;

/**
 * The allowlist. A route is reachable without a session ONLY if its exact path
 * is on this list.
 *
 * Add to it by reading what the endpoint actually RETURNS, never by what its
 * name suggests. Every entry below was checked against its controller and
 * returns counts/percentages/dates only -- no employee names, no employee
 * codes, no database ids, no contact details, and nothing pay-related.
 *
 * DO NOT ADD, under any circumstances:
 *   /api/attendence-reports/get-attendence-report  -> rows carry "Account Number" and "LOP"
 *   /api/pay-slips/*                               -> payroll
 *   /api/employee-bank-details/*                   -> bank details
 * A shared key makes data semi-public. Pay is not public at any strength.
 */
const PUBLIC_ATTENDANCE_ROUTES = [
  "/api/attendance/stats/headcount",
  "/api/attendance/stats/today",
  "/api/attendance/stats/status-summary",
  "/api/attendance/stats/monthly",
  "/api/attendance/stats/yearly",
  "/api/attendance/stats/range",
  "/api/attendance/stats/departments",
  // "/api/attendance/stats/late" is deliberately NOT exposed: lateIn is false
  // on every attendance record Torii has, so the endpoint can only return
  // zeros. Re-add it here and in publicAttendanceStatsRouter.js once
  // late-arrival capture is working.
];

const normalizePath = (p = "") =>
  p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p;

const isPublicAttendanceRoute = (path) =>
  PUBLIC_ATTENDANCE_ROUTES.includes(normalizePath(path));

/**
 * The calling client's address.
 *
 * This application does not set `trust proxy`, deliberately -- doing so would
 * change req.ip, req.protocol and req.secure for every route, and the auth
 * cookie's `secure` flag keys off NODE_ENV rather than the request, so the
 * blast radius is not worth it. Instead the client address is resolved here,
 * for this middleware only.
 *
 * Nginx is configured with `proxy_set_header X-Forwarded-For
 * $proxy_add_x_forwarded_for`, which APPENDS the real peer to whatever the
 * client sent. Anything a caller puts in that header therefore ends up to the
 * LEFT of the address nginx added, so the last entry is the only one that can
 * be trusted. This assumes exactly one proxy hop, which is this deployment.
 */
const clientIp = (req) => {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    const hops = forwarded.split(",").map((h) => h.trim()).filter(Boolean);
    if (hops.length) return hops[hops.length - 1];
  }
  return req.ip || req.connection?.remoteAddress || "unknown";
};

/* ------------------------------------------------------------------ *
 * Rate limiting -- in-memory, per IP, public branch only.
 * Deliberately dependency-free so deploying this is "git pull + restart"
 * with no npm install on the server.
 * ------------------------------------------------------------------ */
const RATE_LIMIT_MAX = Number(process.env.ATTENDANCE_API_RATE_LIMIT || 60);
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const rateBuckets = new Map();

const takeRateLimitToken = (ip) => {
  const now = Date.now();
  const windowStart = now - RATE_LIMIT_WINDOW_MS;

  const hits = (rateBuckets.get(ip) || []).filter((t) => t > windowStart);
  hits.push(now);
  rateBuckets.set(ip, hits);

  // Opportunistic sweep so the map cannot grow without bound.
  if (rateBuckets.size > 5000) {
    for (const [key, times] of rateBuckets) {
      if (!times.some((t) => t > windowStart)) rateBuckets.delete(key);
    }
  }

  return {
    allowed: hits.length <= RATE_LIMIT_MAX,
    retryAfterSeconds: Math.max(
      1,
      Math.ceil((hits[0] + RATE_LIMIT_WINDOW_MS - now) / 1000)
    ),
  };
};

/* ------------------------------------------------------------------ *
 * Organisation pin.
 * Hibi is multi-tenant: every employee, attendance row, holiday and status
 * type carries an orgId. An anonymous caller has no session to scope by, and
 * is NOT allowed to name a tenant, so the organisation is pinned server-side
 * and resolved once at first use.
 * ------------------------------------------------------------------ */
let cachedOrgId = null;

const resolvePublicOrgId = async () => {
  if (cachedOrgId) return cachedOrgId;

  const configuredId = String(process.env.ATTENDANCE_API_ORG_ID || "").trim();
  if (configuredId) {
    if (!ObjectId.isValid(configuredId)) return null;
    cachedOrgId = new ObjectId(configuredId);
    return cachedOrgId;
  }

  const configuredName = String(
    process.env.ATTENDANCE_API_ORG_NAME || ""
  ).trim();
  if (!configuredName) return null;

  const org = await organizationSchema
    .findOne({ name: configuredName }, { _id: 1 })
    .lean();
  if (!org) return null;

  cachedOrgId = org._id;
  return cachedOrgId;
};

/* ------------------------------------------------------------------ *
 * Audit log. Every anonymous call, matched or not. Repeated 401s from one
 * IP are how you find out somebody is guessing the key.
 * ------------------------------------------------------------------ */
const logPublicCall = (req, outcome) => {
  const stamp = getISTDateAndTime().toISOString().replace("T", " ").slice(0, 19);
  const ip = clientIp(req);
  console.log(
    `[publicAttendance] ${stamp} IST  ${ip}  ${req.method} ${req.originalUrl}  -> ${outcome}`
  );
};

const publicAttendanceAccess = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  const hasBearer = authHeader && authHeader.startsWith("Bearer ");
  const hasCookie = req.cookies && req.cookies[COOKIE_NAME];

  // Signed-in callers keep the normal path and their usual org scoping.
  // Nothing about the application changes for them.
  if (hasBearer || hasCookie) return verifyUser(req, res, next);

  try {
    const limit = takeRateLimitToken(clientIp(req));
    if (!limit.allowed) {
      logPublicCall(req, "429 rate limited");
      res.set("Retry-After", String(limit.retryAfterSeconds));
      return res.status(429).json({
        message: `Rate limit exceeded. This API allows ${RATE_LIMIT_MAX} requests per minute.`,
        code: "PUBLIC_API_RATE_LIMITED",
        retryAfterSeconds: limit.retryAfterSeconds,
      });
    }

    // ── the key, checked before anything else is read ──────────────────
    const expectedKey = String(process.env.ATTENDANCE_API_KEY || "").trim();
    if (!expectedKey) {
      console.warn(
        "[publicAttendance] ATTENDANCE_API_KEY is not set - anonymous access refused."
      );
      logPublicCall(req, "503 key not configured");
      return res.status(503).json({
        message:
          "The public attendance API is not configured on this server. " +
          "Ask the administrator to set ATTENDANCE_API_KEY.",
        code: "PUBLIC_API_NOT_CONFIGURED",
      });
    }

    const suppliedKey = String(req.header("x-api-key") || "");
    // Compared over fixed-length SHA-256 digests, so neither the key's length
    // nor how much of it is right can be read off the response time.
    const expectedDigest = crypto
      .createHash("sha256")
      .update(expectedKey)
      .digest();
    const suppliedDigest = crypto
      .createHash("sha256")
      .update(suppliedKey)
      .digest();
    if (!suppliedKey || !crypto.timingSafeEqual(expectedDigest, suppliedDigest)) {
      logPublicCall(req, "401 key rejected");
      return res.status(401).json({
        message:
          "A valid x-api-key header is required to use the attendance API without signing in.",
        code: "PUBLIC_API_KEY_INVALID",
      });
    }

    // Key is good. Now resolve the tenant -- server-side, never from the request.
    const orgId = await resolvePublicOrgId();
    if (!orgId) {
      console.warn(
        "[publicAttendance] ATTENDANCE_API_ORG_ID / ATTENDANCE_API_ORG_NAME is not set or does not match an organization."
      );
      logPublicCall(req, "503 org not configured");
      return res.status(503).json({
        message:
          "The public attendance API is not bound to an organization on this server. " +
          "Ask the administrator to set ATTENDANCE_API_ORG_ID.",
        code: "PUBLIC_API_ORG_NOT_CONFIGURED",
      });
    }

    // A minimal stand-in user: no privilegeId, no roleId, no teamId, and
    // deliberately NO orgId. Any controller that scopes by req.user.orgId --
    // i.e. every existing one -- therefore fails closed with a 400 rather than
    // quietly serving data, should a route ever be added to the allowlist by
    // mistake. The pinned tenant is handed over on req.publicOrgId, which only
    // the public stats controller reads.
    req.user = { _id: null, firstName: "Public", lastName: "API" };
    req.username = "Public API";
    req.isPublicRequest = true;
    req.publicOrgId = orgId;

    logPublicCall(req, "200 key accepted");
    return next();
  } catch (err) {
    console.error("[publicAttendanceAccess] error:", err);
    return res.status(500).json({ message: "Internal Server Error" });
  }
};

module.exports = {
  publicAttendanceAccess,
  isPublicAttendanceRoute,
  PUBLIC_ATTENDANCE_ROUTES,
  resolvePublicOrgId,
};
