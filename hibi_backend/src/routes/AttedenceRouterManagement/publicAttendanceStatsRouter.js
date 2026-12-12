const { applyRoutes } = require('../../utils/routerUtils');
const {
  getHeadcount,
  getTodayStats,
  getStatusSummary,
  getMonthlyStats,
  getYearlyStats,
  getRangeStats,
  getDepartmentStats,
} = require('../../controllers/AttendenceControler/publicAttendanceStatsController');

/**
 * Attendance statistics, aggregate-only.
 *
 * Mounted at /api/attendance/stats. Every path here is also listed in
 * PUBLIC_ATTENDANCE_ROUTES (src/middleware/publicAttendanceAccess.js), which
 * lets an anonymous caller holding the shared x-api-key reach them. Signed-in
 * callers reach them through the normal verifyUser path and are scoped to
 * their own organisation.
 *
 * Read-only. Nothing here creates, updates or deletes.
 */
const publicAttendanceStatsRouteDefinitions = [
  {
    method: 'GET',
    path: '/headcount',
    handlers: getHeadcount,
    description: 'Total, active and inactive staff counts.',
    group: 'Attendance Statistics',
  },
  {
    method: 'GET',
    path: '/today',
    handlers: getTodayStats,
    description: "Present/absent/leave counts for today, or for ?date=YYYY-MM-DD.",
    group: 'Attendance Statistics',
  },
  {
    method: 'GET',
    path: '/status-summary',
    handlers: getStatusSummary,
    description: 'Count per attendance status across ?from= and ?to=.',
    group: 'Attendance Statistics',
  },
  {
    method: 'GET',
    path: '/monthly',
    handlers: getMonthlyStats,
    description: 'Per-day series and month totals for ?month=YYYY-MM.',
    group: 'Attendance Statistics',
  },
  {
    method: 'GET',
    path: '/yearly',
    handlers: getYearlyStats,
    description: 'Per-month totals and working days for ?year=YYYY.',
    group: 'Attendance Statistics',
  },
  {
    method: 'GET',
    path: '/range',
    handlers: getRangeStats,
    description: 'Daily trend series for an arbitrary ?from=/?to= range.',
    group: 'Attendance Statistics',
  },
  {
    method: 'GET',
    path: '/departments',
    handlers: getDepartmentStats,
    description: 'Department-wise attendance percentage for a period.',
    group: 'Attendance Statistics',
  },
  // '/late' (getLateArrivalStats) is intentionally not registered. The
  // controller is written and tested, but lateIn is false on every attendance
  // record Torii has, so it could only ever answer with zeros. To bring it
  // back once late-arrival capture works: restore the definition here and the
  // path in PUBLIC_ATTENDANCE_ROUTES.
];

const router = applyRoutes(publicAttendanceStatsRouteDefinitions);

module.exports = {
  router,
  definitions: publicAttendanceStatsRouteDefinitions,
};
