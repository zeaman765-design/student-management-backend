const mongoose = require("mongoose");
const User = require("../models/User");
const Role = require("../models/Role");
const UserRole = require("../models/UserRole");
const AuditLog = require("../models/AuditLog");
const { ROLE_PERMISSION_KEYS } = require("./permissionMatrix");
const {
    runAuditedTransaction,
    TRANSACTION_OUTCOMES,
    getAuditedTransactionOutcome
} = require("./auditedTransaction");

const CANONICAL_ROLE_KEYS = new Set(Object.keys(ROLE_PERMISSION_KEYS));

// Intentionally empty until an explicit role policy is approved. Keeping the
// policy internal prevents callers from enabling a grant/revoke path through
// request data or dependency injection.
const ASSIGNABLE_ROLE_KEYS = new Set();
const MANAGEABLE_ROLE_KEYS = new Set();

const APPROVED_REVOCATION_REASONS = new Set([
    "owner_approved", "staff_verified", "attempt_limit", "expired", "manual_review",
    "policy_blocked", "duplicate_request", "invalid_request"
]);

const fail = (statusCode, code, message) => Object.assign(new Error(message), {
    statusCode,
    code,
    expose: true
});

const isObjectId = (value) => (typeof value === "string" || value instanceof mongoose.Types.ObjectId) &&
    mongoose.isValidObjectId(value);

const validateId = (value, code, message) => {
    if (!isObjectId(value)) throw fail(400, code, message);
    return value;
};

const validateRoleKey = (roleKey) => {
    if (typeof roleKey !== "string" || !roleKey.trim()) {
        throw fail(400, "INVALID_ROLE_KEY", "A valid role key is required");
    }
    const key = roleKey.trim();
    if (!CANONICAL_ROLE_KEYS.has(key)) {
        throw fail(400, "UNKNOWN_ROLE_KEY", "The requested role is not recognized");
    }
    return key;
};

const validateReason = (reason) => {
    if (typeof reason !== "string" || !APPROVED_REVOCATION_REASONS.has(reason)) {
        throw fail(400, "INVALID_REASON", "An approved revocation reason is required");
    }
    return reason;
};

const withSession = (query, session) => {
    if (!session || !query || typeof query.session !== "function") return query;
    return query.session(session) || query;
};

const readOne = async (query) => (query && typeof query.lean === "function" ? query.lean() : query);

const findUser = async (UserModel, userId, session) => readOne(
    withSession(UserModel.findById(userId).select("_id disabledAt"), session)
);

const findRole = async (RoleModel, roleKey, session) => readOne(
    withSession(RoleModel.findOne({ key: roleKey }).select("_id key active"), session)
);

const ensureActor = async (UserModel, actorId, session) => {
    const actor = await findUser(UserModel, actorId, session);
    if (!actor) throw fail(401, "ACTOR_NOT_FOUND", "The acting account could not be found");
    if (actor.disabledAt) throw fail(403, "ACTOR_DISABLED", "The acting account is disabled");
    return actor;
};

const ensureTarget = async (UserModel, targetUserId, session) => {
    const target = await findUser(UserModel, targetUserId, session);
    if (!target) throw fail(404, "TARGET_NOT_FOUND", "The target user could not be found");
    return target;
};

// Grants must never add roles to disabled accounts. Revocation intentionally
// keeps using ensureTarget so a future, explicitly approved lifecycle policy
// can clean up assignments for disabled users.
const ensureEnabledTarget = async (UserModel, targetUserId, session) => {
    const target = await ensureTarget(UserModel, targetUserId, session);
    if (target.disabledAt) {
        throw fail(409, "TARGET_DISABLED", "Role grants cannot be made to a disabled account");
    }
    return target;
};

const ensureRole = async (RoleModel, roleKey, session) => {
    const role = await findRole(RoleModel, roleKey, session);
    if (!role) throw fail(404, "ROLE_NOT_FOUND", "The requested role could not be found");
    if (role.active !== true) throw fail(409, "ROLE_INACTIVE", "The requested role is inactive");
    return role;
};

const isTransactionUnsupported = (error) => error && (
    error.codeName === "IllegalOperation" ||
    /transactions are not supported|transaction numbers are only allowed|replica set/i.test(error.message || "")
);

const isTransactionConflict = (error) => Boolean(error) && (
    error.code === 112 || error.codeName === "WriteConflict" ||
    (typeof error.hasErrorLabel === "function" && error.hasErrorLabel("TransientTransactionError"))
);

const mapTransactionError = (error) => {
    if (error && error.expose) return error;
    if (getAuditedTransactionOutcome(error) === TRANSACTION_OUTCOMES.UNCERTAIN) {
        return fail(503, "TRANSACTION_OUTCOME_UNCERTAIN", "The role change could not be confirmed. Check the account before retrying.");
    }
    if (isTransactionUnsupported(error)) {
        return fail(503, "TRANSACTION_UNSUPPORTED", "Role changes require MongoDB transaction support");
    }
    if (error && error.code === 11000) {
        return fail(409, "DUPLICATE_ROLE_ASSIGNMENT", "The user already has this active role");
    }
    if (isTransactionConflict(error)) {
        return fail(409, "AUTHORIZATION_CHANGED_RETRY", "Authorization data changed during the request. Please retry.");
    }
    return fail(503, "ROLE_ADMINISTRATION_UNAVAILABLE", "The role change could not be confirmed");
};

const mapPreflightError = (error) => {
    if (error && error.expose) return error;
    return fail(503, "ROLE_ADMINISTRATION_UNAVAILABLE", "The role operation could not be completed");
};

const createUserRoleAdministrationService = ({
    UserModel = User,
    RoleModel = Role,
    UserRoleModel = UserRole,
    AuditLogModel = AuditLog,
    connection = UserRoleModel.db,
    transactionRunner = runAuditedTransaction
} = {}) => {
    const toObjectId = (value) => new mongoose.Types.ObjectId(String(value));

    const grantRole = async ({ actorId, targetUserId, roleKey } = {}) => {
        validateId(actorId, "INVALID_ACTOR_ID", "A valid actor ID is required");
        validateId(targetUserId, "INVALID_TARGET_ID", "A valid target user ID is required");
        if (String(actorId) === String(targetUserId)) {
            throw fail(409, "SELF_GRANT", "Administrators cannot grant roles to themselves");
        }
        const key = validateRoleKey(roleKey);
        const actorObjectId = toObjectId(actorId);
        const targetObjectId = toObjectId(targetUserId);

        try {
            await ensureActor(UserModel, actorObjectId);
            await ensureEnabledTarget(UserModel, targetObjectId);
            await ensureRole(RoleModel, key);
        } catch (error) {
            throw mapPreflightError(error);
        }

        // Initial policy: no canonical role is assignable until a reviewed
        // role policy exists. This must happen before any transaction/audit.
        if (!ASSIGNABLE_ROLE_KEYS.has(key)) {
            throw fail(403, "ROLE_NOT_ASSIGNABLE", "This role cannot be assigned until an approved role policy exists");
        }

        try {
            const transactionResult = await transactionRunner({
                connection,
                auditModel: AuditLogModel,
                mutate: async (session) => {
                    const locked = await UserModel.acquireReferenceLock(targetObjectId, session);
                    if (!locked) {
                        throw fail(404, "TARGET_NOT_FOUND", "The target user could not be found");
                    }
                    await ensureActor(UserModel, actorObjectId, session);
                    await ensureEnabledTarget(UserModel, targetObjectId, session);
                    const transactionRole = await ensureRole(RoleModel, key, session);
                    if (!ASSIGNABLE_ROLE_KEYS.has(key)) {
                        throw fail(403, "ROLE_NOT_ASSIGNABLE", "This role cannot be assigned until an approved role policy exists");
                    }

                    const existing = await withSession(UserRoleModel.findOne({
                        user: targetObjectId,
                        role: transactionRole._id,
                        status: "assigned"
                    }), session);
                    if (existing) {
                        throw fail(409, "DUPLICATE_ROLE_ASSIGNMENT", "The user already has this active role");
                    }

                    const [assignment] = await UserRoleModel.create([{
                        user: targetObjectId,
                        role: transactionRole._id,
                        status: "assigned",
                        assignedAt: new Date(),
                        assignedBy: actorObjectId
                    }], { session });
                    if (!assignment || !(assignment._id instanceof mongoose.Types.ObjectId)) {
                        throw fail(503, "STATE_INCONSISTENT", "The role assignment could not be confirmed");
                    }

                    return {
                        assignmentObjectId: assignment._id,
                        roleObjectId: transactionRole._id,
                        assignmentId: String(assignment._id),
                        userId: String(targetObjectId),
                        roleKey: key,
                        status: "assigned"
                    };
                },
                auditEvent: (result) => ({
                    actor: actorObjectId,
                    action: "role.grant",
                    targetType: "UserRole",
                    targetId: result.assignmentObjectId,
                    subjectUserId: targetObjectId,
                    roleId: result.roleObjectId,
                    outcome: "success",
                    reason: "owner_approved"
                })
            });

            const { assignmentObjectId, roleObjectId, ...publicResult } = transactionResult;
            return publicResult;
        } catch (error) {
            throw mapTransactionError(error);
        }
    };

    const revokeRole = async ({ actorId, targetUserId, roleKey, reason } = {}) => {
        validateId(actorId, "INVALID_ACTOR_ID", "A valid actor ID is required");
        validateId(targetUserId, "INVALID_TARGET_ID", "A valid target user ID is required");
        if (String(actorId) === String(targetUserId)) {
            throw fail(409, "SELF_REVOKE", "Administrators cannot revoke their own roles");
        }
        const key = validateRoleKey(roleKey);
        const revocationReason = validateReason(reason);
        const actorObjectId = toObjectId(actorId);
        const targetObjectId = toObjectId(targetUserId);

        try {
            await ensureActor(UserModel, actorObjectId);
            await ensureTarget(UserModel, targetObjectId);
            await ensureRole(RoleModel, key);
        } catch (error) {
            throw mapPreflightError(error);
        }

        // Initial policy: all revocations are blocked, including system_admin
        // until a reviewed last-administrator concurrency guard exists.
        if (!MANAGEABLE_ROLE_KEYS.has(key)) {
            throw fail(403, "ROLE_NOT_REVOCABLE", "This role cannot be revoked until an approved role lifecycle policy exists");
        }

        try {
            const transactionResult = await transactionRunner({
                connection,
                auditModel: AuditLogModel,
                mutate: async (session) => {
                    const locked = await UserModel.acquireReferenceLock(targetObjectId, session);
                    if (!locked) {
                        throw fail(404, "TARGET_NOT_FOUND", "The target user could not be found");
                    }
                    await ensureActor(UserModel, actorObjectId, session);
                    await ensureTarget(UserModel, targetObjectId, session);
                    const transactionRole = await ensureRole(RoleModel, key, session);
                    if (!MANAGEABLE_ROLE_KEYS.has(key)) {
                        throw fail(403, "ROLE_NOT_REVOCABLE", "This role cannot be revoked until an approved role lifecycle policy exists");
                    }

                    const assignment = await withSession(UserRoleModel.findOne({
                        user: targetObjectId,
                        role: transactionRole._id,
                        status: "assigned"
                    }), session);
                    if (!assignment) {
                        throw fail(404, "ACTIVE_ASSIGNMENT_NOT_FOUND", "No active assignment exists for that user and role");
                    }

                    const updated = await withSession(UserRoleModel.findOneAndUpdate(
                        { _id: assignment._id, status: "assigned" },
                        {
                            $set: {
                                status: "revoked",
                                revokedAt: new Date(),
                                revokedBy: actorObjectId,
                                revocationReason
                            }
                        },
                        { new: true, session }
                    ), session);
                    if (!updated) {
                        throw fail(409, "ACTIVE_ASSIGNMENT_CHANGED", "The role assignment changed before it could be revoked");
                    }

                    return {
                        assignmentObjectId: assignment._id,
                        roleObjectId: transactionRole._id,
                        assignmentId: String(assignment._id),
                        userId: String(targetObjectId),
                        roleKey: key,
                        status: "revoked"
                    };
                },
                auditEvent: (result) => ({
                    actor: actorObjectId,
                    action: "role.revoke",
                    targetType: "UserRole",
                    targetId: result.assignmentObjectId,
                    subjectUserId: targetObjectId,
                    roleId: result.roleObjectId,
                    outcome: "success",
                    reason: revocationReason
                })
            });

            const { assignmentObjectId, roleObjectId, ...publicResult } = transactionResult;
            return publicResult;
        } catch (error) {
            throw mapTransactionError(error);
        }
    };

    return { grantRole, revokeRole };
};

module.exports = {
    createUserRoleAdministrationService,
    _testHooks: {
        ASSIGNABLE_ROLE_KEYS,
        MANAGEABLE_ROLE_KEYS
    }
};
