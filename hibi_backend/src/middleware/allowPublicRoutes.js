const {
    publicAttendanceAccess,
    isPublicAttendanceRoute,
} = require('./publicAttendanceAccess');

const allowPublicRoutes = (publicRoutes = []) => {
    return (req, res, next) => {
        if (publicRoutes.includes(req.path)) {
            console.log("Public route accessed:", req.path);
            return next();
        }
        // Attendance statistics: signed-in callers go down the normal verifyUser
        // path untouched; anonymous callers must present a valid x-api-key.
        if (isPublicAttendanceRoute(req.path)) {
            return publicAttendanceAccess(req, res, next);
        }
        return require('./verifyUser')(req, res, next);
    };
};

module.exports = allowPublicRoutes;