#!/usr/bin/env node
/**
 * Shows how the public attendance API is configured on THIS server, and lists
 * the organisations you can pin it to.
 *
 *   node scripts/show-attendance-api-config.js
 *
 * It prints derived facts only. The API key's value is never printed -- only
 * whether it is set and how many characters it is. A secret read into a
 * terminal outlives the session that read it.
 */

require("dotenv").config();
const mongoose = require("mongoose");

const organizationSchema = require("../src/models/organizationSchema");
const employeeSchema = require("../src/models/EmployeeSchemaManagement/employeeSchema");

const describeKey = (name) => {
  const value = String(process.env[name] || "").trim();
  if (!value) return `${name.padEnd(26)} NOT SET  -> anonymous access is refused with 503`;
  return `${name.padEnd(26)} set, ${value.length} characters`;
};

(async () => {
  console.log("\nPublic attendance API configuration\n");
  console.log(" ", describeKey("ATTENDANCE_API_KEY"));

  const orgId = String(process.env.ATTENDANCE_API_ORG_ID || "").trim();
  const orgName = String(process.env.ATTENDANCE_API_ORG_NAME || "").trim();
  console.log(
    "  ATTENDANCE_API_ORG_ID      " + (orgId || "NOT SET")
  );
  console.log(
    "  ATTENDANCE_API_ORG_NAME    " + (orgName || "NOT SET")
  );
  console.log(
    "  ATTENDANCE_API_RATE_LIMIT  " +
      (process.env.ATTENDANCE_API_RATE_LIMIT || "60 (default)") +
      " requests/minute per IP"
  );

  if (!orgId && !orgName) {
    console.log(
      "\n  The API is not bound to an organization, so anonymous callers get a 503."
    );
  }

  const uri = process.env.MONGO_URI;
  if (!uri) {
    console.log("\nMONGO_URI is not set here, so organisations cannot be listed.\n");
    process.exit(0);
  }

  await mongoose.connect(uri);

  const orgs = await organizationSchema.find({}, { _id: 1, name: 1 }).lean();
  const counts = await employeeSchema.aggregate([
    { $group: { _id: "$orgId", staff: { $sum: 1 } } },
  ]);
  const countMap = new Map(counts.map((c) => [String(c._id), c.staff]));

  console.log("\nOrganisations in this database\n");
  orgs.forEach((o) => {
    const pinned =
      String(o._id) === orgId || o.name === orgName ? "  <-- currently pinned" : "";
    console.log(
      `  ${String(o._id)}  ${String(countMap.get(String(o._id)) || 0).padStart(5)} staff  ${o.name}${pinned}`
    );
  });

  console.log(
    "\nTo pin one, put its id in the backend .env and restart the server:\n" +
      "  ATTENDANCE_API_ORG_ID=<the id from the left-hand column>\n"
  );

  await mongoose.disconnect();
  process.exit(0);
})().catch((err) => {
  console.error("\nFailed:", err.message, "\n");
  process.exit(1);
});
