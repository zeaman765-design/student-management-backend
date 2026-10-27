// Code-only permission definitions. This module never writes seed records.
const PERMISSIONS = [
    ["academic_years:read", "academic_years", "read"],
    ["academic_years:create", "academic_years", "create"],
    ["academic_years:update", "academic_years", "update"],
    ["academic_years:delete", "academic_years", "delete"],
    ["classes:read", "classes", "read"], ["classes:create", "classes", "create"], ["classes:update", "classes", "update"], ["classes:delete", "classes", "delete"],
    ["sections:read", "sections", "read"], ["sections:create", "sections", "create"], ["sections:update", "sections", "update"], ["sections:delete", "sections", "delete"],
    ["organizational_units:read", "organizational_units", "read"], ["organizational_units:create", "organizational_units", "create"],
    ["departments:read", "departments", "read"], ["departments:create", "departments", "create"],
    ["programs:read", "programs", "read"], ["programs:create", "programs", "create"],
    ["students:read:any", "students", "read:any"], ["students:read:own", "students", "read:own"],
    ["students:create", "students", "create"], ["students:update", "students", "update"], ["students:delete", "students", "delete"],
    ["profile:read:own", "profile", "read:own"],
    ["files:upload:manage", "files", "upload:manage"],
    ["users:read", "users", "read"], ["users:delete", "users", "delete"],
    ["users:roles:manage", "users", "roles:manage"],
    ["users:legacy-role-label:update", "users", "legacy-role-label:update"]
].map(([key, resource, action]) => ({ key, resource, action }));

// Staff entries intentionally have no academic permissions until assignment
// models and scope checks exist. System-admin assignments are manually provisioned.
const ROLE_PERMISSION_KEYS = Object.freeze({
    student: ["academic_years:read", "classes:read", "sections:read", "organizational_units:read", "departments:read", "programs:read", "students:read:own", "profile:read:own"],
    lecturer: [],
    academic_staff: [],
    system_admin: PERMISSIONS.map((permission) => permission.key)
});

module.exports = { PERMISSIONS, ROLE_PERMISSION_KEYS };
