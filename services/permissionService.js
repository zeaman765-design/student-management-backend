const UserRole = require("../models/UserRole");
const Role = require("../models/Role");
const RolePermission = require("../models/RolePermission");
const Permission = require("../models/Permission");
const Student = require("../models/student");
const { PERMISSIONS, ROLE_PERMISSION_KEYS } = require("./permissionMatrix");

const createPermissionService = ({
    UserRoleModel = UserRole, RoleModel = Role,
    RolePermissionModel = RolePermission, PermissionModel = Permission,
    StudentModel = Student, readiness = () => true
} = {}) => {
    const withSession = (query, session) => (session ? query.session(session) : query);

    const resolve = async (userId, { session } = {}) => {
        if (!readiness()) throw Object.assign(new Error("Authorization is unavailable"), { statusCode: 503 });
        try {
            const rows = await withSession(
                UserRoleModel.find({ user: userId, status: "assigned" }),
                session
            ).lean();
            const assignments = rows.filter((row) => row.status === "assigned");
            const roleIds = [...new Set(assignments.map((row) => String(row.role)))];
            if (!roleIds.length) return { roleKeys: [], permissions: new Set() };
            const roleRows = await withSession(
                RoleModel.find({ _id: { $in: roleIds }, active: true }),
                session
            ).lean();
            const roles = roleRows.filter((role) => role.active === true && Object.prototype.hasOwnProperty.call(ROLE_PERMISSION_KEYS, role.key));
            const activeRoleIds = new Set(roles.map((role) => String(role._id)));
            if (!activeRoleIds.size) return { roleKeys: [], permissions: new Set() };
            const activeAssignments = assignments.filter((row) => activeRoleIds.has(String(row.role)));
            const mappings = await withSession(
                RolePermissionModel.find({ role: { $in: [...activeRoleIds] } }),
                session
            ).lean();
            const permissionIds = [...new Set(mappings.map((row) => String(row.permission)))];
            const permissions = permissionIds.length
                ? await withSession(
                    PermissionModel.find({ _id: { $in: permissionIds } }),
                    session
                ).lean()
                : [];
            const permissionById = new Map(permissions.map((item) => [String(item._id), item.key]));
            const roleKeyById = new Map(roles.map((role) => [String(role._id), role.key]));
            const allowedKeys = new Set(PERMISSIONS.map((item) => item.key));
            const resolved = new Set();
            for (const mapping of mappings) {
                if (!activeRoleIds.has(String(mapping.role))) continue;
                const key = permissionById.get(String(mapping.permission));
                const roleKey = roleKeyById.get(String(mapping.role));
                if (key && allowedKeys.has(key) && ROLE_PERMISSION_KEYS[roleKey].includes(key)) resolved.add(key);
            }
            return {
                roleKeys: roles.filter((role) => activeAssignments.some((row) => String(row.role) === String(role._id))).map((role) => role.key),
                permissions: resolved
            };
        } catch (error) {
            throw Object.assign(new Error("Authorization data could not be verified"), { statusCode: 503, cause: error });
        }
    };

    // A student role only receives catalog and own-record access after the
    // explicit staff-controlled identity link has been verified.
    const requiresVerifiedStudentLink = (context, permissionKey) =>
        context.roleKeys.includes("student") &&
        !context.roleKeys.includes("system_admin") &&
        (permissionKey.startsWith("students:") || permissionKey.includes(":read"));

    // No lecturer or academic-staff data access before assignment scope exists.
    const isAssignmentScopedStaff = (context) =>
        !context.roleKeys.includes("system_admin") &&
        (context.roleKeys.includes("lecturer") || context.roleKeys.includes("academic_staff"));

    const ASSIGNMENT_SCOPED_DATA_RESOURCES = [
        "academic_years", "classes", "sections", "departments", "programs", "organizational_units"
    ];

    const isAssignmentScopedDataKey = (permissionKey) =>
        permissionKey.startsWith("students:") ||
        ASSIGNMENT_SCOPED_DATA_RESOURCES.some((name) => permissionKey.startsWith(name + ":"));

    // Applies the same scoping rules used for hasPermission(). The verified
    // student link is resolved once for the whole candidate set.
    const evaluateEffectiveKeys = async (context, keys, { session } = {}) => {
        const candidates = keys.filter((key) => context.permissions.has(key));
        let studentLinkVerified = null;

        if (candidates.some((key) => requiresVerifiedStudentLink(context, key))) {
            const linked = await withSession(
                StudentModel.findOne({
                    linkedUser: context.userId,
                    identityVerifiedAt: { $type: "date" },
                    identityVerifiedBy: { $type: "objectId" }
                }),
                session
            ).select("_id").lean();
            studentLinkVerified = Boolean(linked);
        }

        const assignmentScopedStaff = isAssignmentScopedStaff(context);
        return new Set(candidates.filter((key) => {
            if (assignmentScopedStaff && isAssignmentScopedDataKey(key)) return false;
            if (requiresVerifiedStudentLink(context, key) && !studentLinkVerified) return false;
            return true;
        }));
    };

    const hasPermission = async (userId, permissionKey, { session } = {}) => {
        const context = await resolve(userId, { session });
        if (!context.permissions.has(permissionKey)) return false;
        const effective = await evaluateEffectiveKeys({ ...context, userId }, [permissionKey], { session });
        return effective.has(permissionKey);
    };

    const getEffectivePermissions = async (userId, { session } = {}) => {
        const context = await resolve(userId, { session });
        return evaluateEffectiveKeys({ ...context, userId }, [...context.permissions], { session });
    };

    return { resolve, hasPermission, getEffectivePermissions };
};

module.exports = { createPermissionService, ROLE_PERMISSION_KEYS };
