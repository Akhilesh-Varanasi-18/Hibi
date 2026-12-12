/**
 * Aggregate-only attendance statistics.
 *
 * Every response in this file is counts, percentages and dates. No employee
 * name, employee code, database id, email address, phone number, department
 * manager, salary or bank detail is read into any response, by construction:
 * the only employee fields this file ever projects are dateOfJoining,
 * dateOfLeaving, departmentId and status.
 *
 * These are the routes on the PUBLIC_ATTENDANCE_ROUTES allowlist in
 * src/middleware/publicAttendanceAccess.js. Read that file before adding
 * anything here.
 *
 * Date handling follows the convention already used across the attendance
 * controllers: day boundaries are set with setUTCHours() and a row's day is
 * bucketed with $dateToString over logInTime (falling back to logOutTime), so
 * these numbers agree with what the dashboard shows.
 */

const mongoose = require("mongoose");

const dailyAttendenceSchema = require("../../models/AttendenceSchemaManagement/dailyAttendenceSchema");
const attendenceStatusTypesSchema = require("../../models/AttendenceSchemaManagement/attendenceStatusTypesSchema");
const holidaysSchema = require("../../models/AttendenceSchemaManagement/holidaysSchema");
const employeeSchema = require("../../models/EmployeeSchemaManagement/employeeSchema");
const departmentSchema = require("../../models/EmployeeSchemaManagement/departmentSchema");
const statusTypeSchema = require("../../models/statusSchema");
const { getISTDateAndTime } = require("../../utils/timeFunction");

const ObjectId = mongoose.Types.ObjectId;

const MAX_RANGE_DAYS = 366;

/* ------------------------------------------------------------------ *
 * Validation
 *
 * Express parses query strings with qs, so ?date[$gt]=x arrives as an OBJECT.
 * Every reader below therefore rejects anything that is not a plain string
 * before it goes anywhere near a query.
 * ------------------------------------------------------------------ */

const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const YEAR_RE = /^\d{4}$/;

class BadRequest extends Error {}

const readDate = (value, field, { required = true, fallback = null } = {}) => {
  if (value === undefined || value === "") {
    if (required && !fallback) {
      throw new BadRequest(`'${field}' is required, in YYYY-MM-DD format.`);
    }
    return fallback;
  }
  if (typeof value !== "string" || !DATE_RE.test(value)) {
    throw new BadRequest(`'${field}' must be a date in YYYY-MM-DD format.`);
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || !value.startsWith(toDateKey(parsed))) {
    throw new BadRequest(`'${field}' is not a real calendar date.`);
  }
  return value;
};

const readMonth = (value, field) => {
  if (typeof value !== "string" || !MONTH_RE.test(value)) {
    throw new BadRequest(`'${field}' must be a month in YYYY-MM format.`);
  }
  return value;
};

const readYear = (value, field) => {
  if (typeof value !== "string" || !YEAR_RE.test(value)) {
    throw new BadRequest(`'${field}' must be a four-digit year, e.g. 2026.`);
  }
  const year = Number(value);
  if (year < 2000 || year > 2100) {
    throw new BadRequest(`'${field}' must be between 2000 and 2100.`);
  }
  return year;
};

/* ------------------------------------------------------------------ *
 * Dates
 * ------------------------------------------------------------------ */

const toDateKey = (date) => date.toISOString().split("T")[0];

const startOfDay = (dateStr) => {
  const d = new Date(dateStr);
  d.setUTCHours(0, 0, 0, 0);
  return d;
};

const endOfDay = (dateStr) => {
  const d = new Date(dateStr);
  d.setUTCHours(23, 59, 59, 999);
  return d;
};

/** Today's calendar date in IST, the timezone this application works in. */
const istToday = () => getISTDateAndTime().toISOString().split("T")[0];

const listDates = (fromStr, toStr) => {
  const dates = [];
  const cursor = startOfDay(fromStr);
  const last = startOfDay(toStr);
  while (cursor <= last) {
    dates.push(toDateKey(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
};

const assertRange = (fromStr, toStr) => {
  if (startOfDay(fromStr) > startOfDay(toStr)) {
    throw new BadRequest("'from' must not be later than 'to'.");
  }
  const days = listDates(fromStr, toStr).length;
  if (days > MAX_RANGE_DAYS) {
    throw new BadRequest(
      `The requested range covers ${days} days. The maximum is ${MAX_RANGE_DAYS} days; request it in smaller pieces.`
    );
  }
};

const isSunday = (dateStr) => new Date(`${dateStr}T00:00:00.000Z`).getUTCDay() === 0;

const round2 = (n) => Math.round(n * 100) / 100;

const percentage = (attended, possible) =>
  possible > 0 ? round2((attended / possible) * 100) : 0;

/* ------------------------------------------------------------------ *
 * Shared lookups
 * ------------------------------------------------------------------ */

/** Which organisation this request may see. Pinned server-side for anonymous
 *  callers; taken from the session for signed-in ones. */
const resolveOrgId = (req) => {
  const orgId = req.isPublicRequest ? req.publicOrgId : req?.user?.orgId;
  if (!orgId) {
    throw new BadRequest("Organization could not be resolved for this request.");
  }
  return new ObjectId(orgId);
};

/**
 * statusId -> canonical label, built from this org's attendance status types.
 *
 * Organisations configure these rows themselves and the data is not
 * consistent between them: Torii, for instance, carries twelve rows where
 * there should be six, with both "P" and "PR" for PRESENT. So the full name
 * is matched first and the short code only used as a fallback -- the name is
 * the field people actually fill in meaningfully.
 *
 * A status that matches NEITHER is counted as `unclassified` and reported as
 * such. It must never be folded silently into `present`: that turns a
 * configuration problem in one org into a wrong attendance figure that looks
 * perfectly plausible.
 */
const NAME_LABELS = {
  PRESENT: "present",
  ABSENT: "absentMarked",
  "WORK FROM HOME": "workFromHome",
  WORKFROMHOME: "workFromHome",
  "FIRST HALF": "halfDay",
  "SECOND HALF": "halfDay",
  "HALF DAY": "halfDay",
  "FULL DAY": "onLeave",
  LEAVE: "onLeave",
};

const SHORT_NAME_LABELS = {
  P: "present",
  PR: "present",
  WFH: "workFromHome",
  FH: "halfDay",
  SH: "halfDay",
  HD: "halfDay",
  FD: "onLeave",
  L: "onLeave",
  AB: "absentMarked",
};

const getStatusLabelMap = async (orgId) => {
  const types = await attendenceStatusTypesSchema
    .find({ orgId }, { _id: 1, name: 1, shortName: 1 })
    .lean();

  const map = new Map();
  types.forEach((t) => {
    const byName = NAME_LABELS[String(t.name || "").trim().toUpperCase()];
    const byShort = SHORT_NAME_LABELS[String(t.shortName || "").trim().toUpperCase()];
    const label = byName || byShort;
    if (label) {
      map.set(t._id.toString(), label);
    } else {
      console.warn(
        `[attendanceStats] org ${orgId}: attendance status "${t.name}" (${t.shortName}) is not recognised; its records will be reported as unclassified.`
      );
    }
  });
  return map;
};

/** 'YYYY-MM-DD' -> holiday name, expanded from each holiday's from/to range. */
const getHolidayMap = async (orgId, from, to) => {
  const holidays = await holidaysSchema
    .find(
      { orgId, fromDate: { $lte: to }, toDate: { $gte: from } },
      { name: 1, fromDate: 1, toDate: 1 }
    )
    .lean();

  const map = {};
  holidays.forEach((h) => {
    const cursor = new Date(h.fromDate);
    cursor.setUTCHours(0, 0, 0, 0);
    const last = new Date(h.toDate);
    last.setUTCHours(0, 0, 0, 0);
    while (cursor <= last) {
      map[toDateKey(cursor)] = h.name;
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
  });
  return map;
};

/**
 * The roster, projected down to the four fields these statistics need.
 * Nothing identifying is read: no name, no code, no contact, no pay.
 */
const getRoster = async (orgId) =>
  employeeSchema
    .find(
      { orgId },
      { _id: 1, dateOfJoining: 1, dateOfLeaving: 1, departmentId: 1, status: 1 }
    )
    .lean();

/** How many people were on the payroll on a given date. */
const headcountOn = (roster, dateStr) => {
  const day = new Date(`${dateStr}T00:00:00.000Z`).getTime();
  return roster.filter((e) => {
    const joined = e.dateOfJoining ? new Date(e.dateOfJoining).getTime() : null;
    const left = e.dateOfLeaving ? new Date(e.dateOfLeaving).getTime() : null;
    if (joined !== null && joined > day) return false;
    if (left !== null && left < day) return false;
    return true;
  }).length;
};

/** Attendance rows for a range, grouped by day and status. */
const getCountsByDate = async (orgId, from, to) => {
  const rows = await dailyAttendenceSchema.aggregate([
    {
      $match: {
        orgId,
        $or: [
          { logInTime: { $gte: from, $lte: to } },
          { logOutTime: { $gte: from, $lte: to } },
        ],
      },
    },
    {
      $project: {
        statusId: 1,
        lateIn: 1,
        logDate: {
          $dateToString: {
            format: "%Y-%m-%d",
            date: { $ifNull: ["$logInTime", "$logOutTime"] },
          },
        },
      },
    },
    {
      $group: {
        _id: { date: "$logDate", statusId: "$statusId" },
        count: { $sum: 1 },
        late: { $sum: { $cond: [{ $eq: ["$lateIn", true] }, 1, 0] } },
      },
    },
  ]);
  return rows;
};

/** Attendance rows for a range, grouped by employee and status. */
const getCountsByEmployee = async (orgId, from, to) =>
  dailyAttendenceSchema.aggregate([
    {
      $match: {
        orgId,
        $or: [
          { logInTime: { $gte: from, $lte: to } },
          { logOutTime: { $gte: from, $lte: to } },
        ],
      },
    },
    {
      $group: {
        _id: { employeeId: "$employeeId", statusId: "$statusId" },
        count: { $sum: 1 },
      },
    },
  ]);

const emptyDay = () => ({
  present: 0,
  workFromHome: 0,
  halfDay: 0,
  onLeave: 0,
  absentMarked: 0,
  unclassified: 0,
  lateArrivals: 0,
});

/**
 * Build the per-day series for a range.
 *
 * Absence is the absence of a record: Hibi does not store a row for a day an
 * employee did not attend (it synthesises "AB" in memory when rendering), so
 * absent = headcount that day - everyone who does have a row.
 */
const buildDailySeries = async (orgId, fromStr, toStr) => {
  const from = startOfDay(fromStr);
  const to = endOfDay(toStr);

  const [roster, statusLabels, holidayMap, rows] = await Promise.all([
    getRoster(orgId),
    getStatusLabelMap(orgId),
    getHolidayMap(orgId, from, to),
    getCountsByDate(orgId, from, to),
  ]);

  const buckets = {};
  rows.forEach((row) => {
    const date = row._id.date;
    if (!date) return;
    if (!buckets[date]) buckets[date] = emptyDay();
    const label = statusLabels.get(String(row._id.statusId)) || "unclassified";
    buckets[date][label] += row.count;
    buckets[date].lateArrivals += row.late || 0;
  });

  // Days that have not happened yet carry no attendance and must not be
  // counted as absence. Without this a query for the current month divides by
  // the whole month's working days while only part of it has elapsed, and
  // reports an attendance percentage roughly half what it should be.
  const today = istToday();

  const days = listDates(fromStr, toStr).map((date) => {
    const holiday = holidayMap[date] || null;
    const isWorkingDay = !holiday && !isSunday(date);
    const isFuture = date > today;
    const totalStaff = headcountOn(roster, date);
    const bucket = buckets[date] || emptyDay();

    const accountedFor =
      bucket.present +
      bucket.workFromHome +
      bucket.halfDay +
      bucket.onLeave +
      bucket.absentMarked +
      bucket.unclassified;
    const absent = isFuture ? 0 : Math.max(0, totalStaff - accountedFor);

    // A half day counts as half a day attended.
    const attended = bucket.present + bucket.workFromHome + bucket.halfDay * 0.5;

    return {
      date,
      isWorkingDay,
      isFuture,
      holiday,
      totalStaff,
      present: bucket.present,
      workFromHome: bucket.workFromHome,
      halfDay: bucket.halfDay,
      onLeave: bucket.onLeave,
      absent,
      unclassified: bucket.unclassified,
      lateArrivals: bucket.lateArrivals,
      attendancePercentage:
        isWorkingDay && !isFuture ? percentage(attended, totalStaff) : null,
    };
  });

  const holidays = Object.entries(holidayMap)
    .filter(([date]) => date >= fromStr && date <= toStr)
    .map(([date, name]) => ({ date, name }))
    .sort((a, b) => a.date.localeCompare(b.date));

  return { days, holidays, roster };
};

/**
 * Totals and the average percentage.
 *
 * Only working days that have actually elapsed contribute. `workingDays` is
 * how many the period contains; `elapsedWorkingDays` is how many of those are
 * in the past, and is the figure the percentage is computed over.
 */
const summariseDays = (days) => {
  const workingDays = days.filter((d) => d.isWorkingDay);
  const countedDays = workingDays.filter((d) => !d.isFuture);

  const totals = countedDays.reduce(
    (acc, d) => {
      acc.present += d.present;
      acc.workFromHome += d.workFromHome;
      acc.halfDay += d.halfDay;
      acc.onLeave += d.onLeave;
      acc.absent += d.absent;
      acc.unclassified += d.unclassified;
      acc.lateArrivals += d.lateArrivals;
      acc.staffDays += d.totalStaff;
      return acc;
    },
    {
      present: 0,
      workFromHome: 0,
      halfDay: 0,
      onLeave: 0,
      absent: 0,
      unclassified: 0,
      lateArrivals: 0,
      staffDays: 0,
    }
  );

  const attended = totals.present + totals.workFromHome + totals.halfDay * 0.5;

  return {
    workingDays: workingDays.length,
    elapsedWorkingDays: countedDays.length,
    nonWorkingDays: days.length - workingDays.length,
    totals,
    averageAttendancePercentage: percentage(attended, totals.staffDays),
  };
};

/* ------------------------------------------------------------------ *
 * Endpoint wrapper -- one place for 400 / 500 handling.
 * ------------------------------------------------------------------ */
const handle = (name, fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof BadRequest) {
      return res.status(400).json({ message: err.message, code: "VALIDATION_ERROR" });
    }
    console.error(`[attendanceStats:${name}]`, err);
    return res.status(500).json({
      message: "Error while computing attendance statistics.",
      code: "INTERNAL_ERROR",
    });
  }
};

/* ------------------------------------------------------------------ *
 * GET /api/attendance/stats/headcount
 * ------------------------------------------------------------------ */
const getHeadcount = handle("headcount", async (req, res) => {
  const orgId = resolveOrgId(req);
  const asOf = istToday();

  const [roster, activeStatus] = await Promise.all([
    getRoster(orgId),
    statusTypeSchema.findOne({ orgId, statusType: "ACTIVE" }, { _id: 1 }).lean(),
  ]);

  const activeStatusId = activeStatus ? String(activeStatus._id) : null;
  const active = activeStatusId
    ? roster.filter((e) => String(e.status) === activeStatusId).length
    : null;

  return res.status(200).json({
    asOf,
    totalStaff: roster.length,
    active,
    inactive: active === null ? null : roster.length - active,
    onRollToday: headcountOn(roster, asOf),
  });
});

/* ------------------------------------------------------------------ *
 * GET /api/attendance/stats/today?date=YYYY-MM-DD
 * ------------------------------------------------------------------ */
const getTodayStats = handle("today", async (req, res) => {
  const orgId = resolveOrgId(req);
  const date = readDate(req.query.date, "date", { fallback: istToday() });

  const { days } = await buildDailySeries(orgId, date, date);
  return res.status(200).json(days[0]);
});

/* ------------------------------------------------------------------ *
 * GET /api/attendance/stats/status-summary?from=&to=
 * ------------------------------------------------------------------ */
const getStatusSummary = handle("status-summary", async (req, res) => {
  const orgId = resolveOrgId(req);
  const from = readDate(req.query.from, "from");
  const to = readDate(req.query.to, "to");
  assertRange(from, to);

  const { days } = await buildDailySeries(orgId, from, to);
  const summary = summariseDays(days);

  return res.status(200).json({
    from,
    to,
    workingDays: summary.workingDays,
    elapsedWorkingDays: summary.elapsedWorkingDays,
    staffDays: summary.totals.staffDays,
    statuses: {
      present: summary.totals.present,
      workFromHome: summary.totals.workFromHome,
      halfDay: summary.totals.halfDay,
      onLeave: summary.totals.onLeave,
      absent: summary.totals.absent,
      unclassified: summary.totals.unclassified,
    },
    lateArrivals: summary.totals.lateArrivals,
    averageAttendancePercentage: summary.averageAttendancePercentage,
  });
});

/* ------------------------------------------------------------------ *
 * GET /api/attendance/stats/monthly?month=YYYY-MM
 * ------------------------------------------------------------------ */
const getMonthlyStats = handle("monthly", async (req, res) => {
  const orgId = resolveOrgId(req);
  const month = readMonth(req.query.month, "month");

  const [year, monthNo] = month.split("-").map(Number);
  const from = `${month}-01`;
  const lastDay = new Date(Date.UTC(year, monthNo, 0)).getUTCDate();
  const to = `${month}-${String(lastDay).padStart(2, "0")}`;

  const { days, holidays } = await buildDailySeries(orgId, from, to);
  const summary = summariseDays(days);

  return res.status(200).json({
    month,
    from,
    to,
    workingDays: summary.workingDays,
    elapsedWorkingDays: summary.elapsedWorkingDays,
    nonWorkingDays: summary.nonWorkingDays,
    holidays,
    totals: summary.totals,
    averageAttendancePercentage: summary.averageAttendancePercentage,
    days,
  });
});

/* ------------------------------------------------------------------ *
 * GET /api/attendance/stats/yearly?year=YYYY
 * ------------------------------------------------------------------ */
const getYearlyStats = handle("yearly", async (req, res) => {
  const orgId = resolveOrgId(req);
  const year = readYear(req.query.year, "year");

  const from = `${year}-01-01`;
  const to = `${year}-12-31`;

  const { days } = await buildDailySeries(orgId, from, to);

  const months = [];
  for (let m = 1; m <= 12; m += 1) {
    const key = `${year}-${String(m).padStart(2, "0")}`;
    const monthDays = days.filter((d) => d.date.startsWith(key));
    const summary = summariseDays(monthDays);
    months.push({
      month: key,
      workingDays: summary.workingDays,
      elapsedWorkingDays: summary.elapsedWorkingDays,
      present: summary.totals.present,
      workFromHome: summary.totals.workFromHome,
      halfDay: summary.totals.halfDay,
      onLeave: summary.totals.onLeave,
      absent: summary.totals.absent,
      lateArrivals: summary.totals.lateArrivals,
      attendancePercentage: summary.averageAttendancePercentage,
    });
  }

  const yearSummary = summariseDays(days);

  return res.status(200).json({
    year,
    from,
    to,
    workingDays: yearSummary.workingDays,
    elapsedWorkingDays: yearSummary.elapsedWorkingDays,
    totals: yearSummary.totals,
    averageAttendancePercentage: yearSummary.averageAttendancePercentage,
    months,
  });
});

/* ------------------------------------------------------------------ *
 * GET /api/attendance/stats/range?from=&to=
 * ------------------------------------------------------------------ */
const getRangeStats = handle("range", async (req, res) => {
  const orgId = resolveOrgId(req);
  const from = readDate(req.query.from, "from");
  const to = readDate(req.query.to, "to");
  assertRange(from, to);

  const { days, holidays } = await buildDailySeries(orgId, from, to);
  const summary = summariseDays(days);

  return res.status(200).json({
    from,
    to,
    workingDays: summary.workingDays,
    elapsedWorkingDays: summary.elapsedWorkingDays,
    nonWorkingDays: summary.nonWorkingDays,
    holidays,
    totals: summary.totals,
    averageAttendancePercentage: summary.averageAttendancePercentage,
    days,
  });
});

/* ------------------------------------------------------------------ *
 * GET /api/attendance/stats/departments?from=&to=
 * ------------------------------------------------------------------ */
const getDepartmentStats = handle("departments", async (req, res) => {
  const orgId = resolveOrgId(req);
  const from = readDate(req.query.from, "from");
  const to = readDate(req.query.to, "to");
  assertRange(from, to);

  const fromDate = startOfDay(from);
  const toDate = endOfDay(to);

  const [roster, statusLabels, holidayMap, rows, departments] =
    await Promise.all([
      getRoster(orgId),
      getStatusLabelMap(orgId),
      getHolidayMap(orgId, fromDate, toDate),
      getCountsByEmployee(orgId, fromDate, toDate),
      departmentSchema.find({ orgId }, { _id: 1, name: 1 }).lean(),
    ]);

  // Only elapsed working days can be attended, so only they belong in the
  // denominator -- otherwise a range running into the future reports every
  // department well below its real attendance.
  const today = istToday();
  const allWorkingDays = listDates(from, to).filter(
    (d) => !holidayMap[d] && !isSunday(d)
  );
  const workingDays = allWorkingDays.filter((d) => d <= today).length;

  const departmentNames = new Map(
    departments.map((d) => [String(d._id), d.name])
  );
  const employeeDepartment = new Map(
    roster.map((e) => [
      String(e._id),
      e.departmentId ? String(e.departmentId) : "unassigned",
    ])
  );

  const buckets = new Map();
  const bucketFor = (key) => {
    if (!buckets.has(key)) {
      buckets.set(key, {
        department: key === "unassigned" ? "Unassigned" : departmentNames.get(key) || "Unknown",
        headcount: 0,
        possibleDays: 0,
        attendedDays: 0,
        present: 0,
        workFromHome: 0,
        halfDay: 0,
        onLeave: 0,
        unclassified: 0,
      });
    }
    return buckets.get(key);
  };

  roster.forEach((e) => {
    const bucket = bucketFor(employeeDepartment.get(String(e._id)));
    bucket.headcount += 1;
    bucket.possibleDays += workingDays;
  });

  rows.forEach((row) => {
    const deptKey = employeeDepartment.get(String(row._id.employeeId));
    if (!deptKey) return; // a record for somebody outside this roster
    const bucket = bucketFor(deptKey);
    const label = statusLabels.get(String(row._id.statusId)) || "unclassified";
    if (label === "unclassified") {
      bucket.unclassified += row.count;
    } else if (label === "present") {
      bucket.present += row.count;
      bucket.attendedDays += row.count;
    } else if (label === "workFromHome") {
      bucket.workFromHome += row.count;
      bucket.attendedDays += row.count;
    } else if (label === "halfDay") {
      bucket.halfDay += row.count;
      bucket.attendedDays += row.count * 0.5;
    } else if (label === "onLeave") {
      bucket.onLeave += row.count;
    }
  });

  const result = [...buckets.values()]
    .map((b) => ({
      department: b.department,
      headcount: b.headcount,
      possibleDays: b.possibleDays,
      present: b.present,
      workFromHome: b.workFromHome,
      halfDay: b.halfDay,
      onLeave: b.onLeave,
      unclassified: b.unclassified,
      attendancePercentage: percentage(b.attendedDays, b.possibleDays),
    }))
    .sort((a, b) => b.attendancePercentage - a.attendancePercentage);

  return res.status(200).json({
    from,
    to,
    workingDays,
    departments: result,
  });
});

/* ------------------------------------------------------------------ *
 * GET /api/attendance/stats/late?from=&to=
 * ------------------------------------------------------------------ */
const getLateArrivalStats = handle("late", async (req, res) => {
  const orgId = resolveOrgId(req);
  const from = readDate(req.query.from, "from");
  const to = readDate(req.query.to, "to");
  assertRange(from, to);

  const fromDate = startOfDay(from);
  const toDate = endOfDay(to);

  const [{ days }, distinct] = await Promise.all([
    buildDailySeries(orgId, from, to),
    dailyAttendenceSchema.distinct("employeeId", {
      orgId,
      lateIn: true,
      $or: [
        { logInTime: { $gte: fromDate, $lte: toDate } },
        { logOutTime: { $gte: fromDate, $lte: toDate } },
      ],
    }),
  ]);

  const byDate = days
    .filter((d) => d.isWorkingDay && !d.isFuture)
    .map((d) => ({ date: d.date, lateArrivals: d.lateArrivals }));

  const totalLateArrivals = byDate.reduce((sum, d) => sum + d.lateArrivals, 0);

  return res.status(200).json({
    from,
    to,
    totalLateArrivals,
    staffWhoWereLateAtLeastOnce: distinct.length,
    averageLateArrivalsPerWorkingDay: byDate.length
      ? round2(totalLateArrivals / byDate.length)
      : 0,
    byDate,
  });
});

module.exports = {
  getHeadcount,
  getTodayStats,
  getStatusSummary,
  getMonthlyStats,
  getYearlyStats,
  getRangeStats,
  getDepartmentStats,
  getLateArrivalStats,
};
