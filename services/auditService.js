const mongoose = require("mongoose");
const AuditLog = require("../models/AuditLog");

const ALLOWED_FIELDS = new Set([
    "actor", "action", "targetType", "targetId", "subjectUserId", "roleId",
    "outcome", "reason", "requestId", "occurredAt"
]);
const SAFE_ACTIONS = new Set([
    "student.verify", "lecturer.invite", "lecturer.invitation.accept", "lecturer.invitation.revoke",
    "role.grant", "role.revoke", "account.disable", "account.enable",
    "student.create", "student.update", "student.delete", "user.delete", "user.legacy-role-label.update",
    "academic-year.create", "academic-year.update", "academic-year.delete",
    "class.create", "class.update", "class.delete", "section.create", "section.update", "section.delete", "organizational-unit.create", "department.create", "program.create",
    "file.upload", "file.publish.start", "file.publish.complete", "file.publish.failure"
]);
const PUBLICATION_ACTION_OUTCOMES = new Map([
    ["file.publish.start", "success"],
    ["file.publish.complete", "success"],
    ["file.publish.failure", "failure"]
]);
const SAFE_TARGET_TYPES = new Set([
    "User", "UserRole", "Student", "StudentVerification", "LecturerInvitation", "Role", "Permission",
    "AcademicYear", "Class", "Section", "OrganizationalUnit", "Department", "Program", "File"
]);
const SAFE_REASONS = new Set([
    "owner_approved", "staff_verified", "attempt_limit", "expired", "manual_review",
    "policy_blocked", "duplicate_request", "invalid_request"
]);
const USER_ROLE_ACTIONS = new Set(["role.grant", "role.revoke"]);
const SECRET_FIELD = /(password|token|secret|code|digest|credential|authorization|private.?key)/i;
const SECRET_VALUE = [
    /\b(?:password|passwd|pwd|token|secret|code|otp|authorization|auth(?:entication)?\s*header|bearer|cookie|api[_ -]?key|credential)\b\s*(?:[:=]\s*|\s+)(?:bearer\s+)?[^\s,;]+/i,
    /(?:password|passwd|pwd|token|secret|code|otp|authorization|bearer|cookie|api[_ -]?key|credential)/i,
    /\b\d{4,10}\b/,
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
];
const SAFE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_OBJECT_ID = /^[a-f\d]{24}$/i;
const OPAQUE_VALUE = /\b[A-Za-z0-9_-]{32,}\b/;

const rejectSecretFields = (value, path = "event", seen = new WeakSet()) => {
    if (typeof value === "string") {
        if ((path.endsWith(".requestId") && SAFE_UUID.test(value)) ||
            (path.endsWith(".targetId") && SAFE_OBJECT_ID.test(value))) return;
        if (SECRET_VALUE.some((pattern) => pattern.test(value)) ||
            (OPAQUE_VALUE.test(value) && !SAFE_UUID.test(value) && !SAFE_OBJECT_ID.test(value))) {
            throw new TypeError("Audit event contains a secret-like value at " + path);
        }
        return;
    }
    if (!value || typeof value !== "object" || value instanceof Date || value instanceof mongoose.Types.ObjectId) return;
    if (seen.has(value)) throw new TypeError("Audit event contains a circular value at " + path);
    seen.add(value);
    for (const [key, nested] of Object.entries(value)) {
        if (SECRET_FIELD.test(key)) {
            throw new TypeError(`Audit event contains a prohibited secret-bearing field at ${path}.${key}`);
        }
        rejectSecretFields(nested, `${path}.${key}`, seen);
    }
};

const validateStringField = (field, value) => {
    if (value === undefined) return;
    if (field === "targetId") {
        if (!(value instanceof mongoose.Types.ObjectId)) {
            throw new TypeError("Audit event targetId must be a typed database identifier");
        }
        return;
    }
    if (field === "requestId") {
        throw new TypeError("Audit event requestId is disabled until a trusted identifier source is configured");
    }
    if (typeof value !== "string") throw new TypeError("Audit event " + field + " must be a string");
    const allowed = field === "action" ? SAFE_ACTIONS :
        field === "targetType" ? SAFE_TARGET_TYPES : SAFE_REASONS;
    if (!allowed.has(value)) throw new TypeError("Audit event " + field + " is not an approved code");
};

const validateTypedField = (field, value) => {
    if (value === undefined) return;
    if (["actor", "subjectUserId", "roleId"].includes(field) &&
        !(value instanceof mongoose.Types.ObjectId)) {
        throw new TypeError("Audit event identifier must be a typed database identifier");
    }
    if (field === "outcome" && !["success", "failure"].includes(value)) {
        throw new TypeError("Audit event outcome is not approved");
    }
    if (field === "occurredAt" && (!(value instanceof Date) || Number.isNaN(value.getTime()))) {
        throw new TypeError("Audit event occurredAt must be a valid Date");
    }
};

const createAuditEvent = async (event, options = {}) => {
    if (!event || typeof event !== "object" || Array.isArray(event)) {
        throw new TypeError("Audit event must be an object");
    }
    rejectSecretFields(event);
    for (const key of Object.keys(event)) {
        if (!ALLOWED_FIELDS.has(key)) {
            throw new TypeError(`Audit event field is not allowed: ${key}`);
        }
    }
    for (const field of ["action", "targetType", "targetId", "reason", "requestId"]) {
        validateStringField(field, event[field]);
    }
    for (const field of ["actor", "subjectUserId", "roleId", "outcome", "occurredAt"]) {
        validateTypedField(field, event[field]);
    }
    if (event.targetType === "UserRole" && !USER_ROLE_ACTIONS.has(event.action)) {
        throw new TypeError("UserRole audit targets are only approved for role grant or revocation events");
    }
    if (event.action === "role.grant") {
        if (event.targetType !== "UserRole" || !(event.targetId instanceof mongoose.Types.ObjectId) ||
            !(event.actor instanceof mongoose.Types.ObjectId) ||
            !(event.subjectUserId instanceof mongoose.Types.ObjectId) ||
            !(event.roleId instanceof mongoose.Types.ObjectId) ||
            event.outcome !== "success" || event.reason !== "owner_approved") {
            throw new TypeError("Role grant audit event is incomplete or not approved");
        }
    } else if (event.action === "role.revoke") {
        if (event.targetType !== "UserRole" || !(event.targetId instanceof mongoose.Types.ObjectId) ||
            !(event.actor instanceof mongoose.Types.ObjectId) ||
            !(event.subjectUserId instanceof mongoose.Types.ObjectId) ||
            !(event.roleId instanceof mongoose.Types.ObjectId) ||
            event.outcome !== "success" || typeof event.reason !== "string") {
            throw new TypeError("Role revocation audit event is incomplete or not approved");
        }
    } else if (event.subjectUserId !== undefined || event.roleId !== undefined) {
        throw new TypeError("Role grant identifiers are only allowed for role grant or revocation events");
    }
    const requiredPublicationOutcome = PUBLICATION_ACTION_OUTCOMES.get(event.action);
    if (requiredPublicationOutcome && event.outcome !== requiredPublicationOutcome) {
        throw new TypeError("Audit event outcome does not match its publication action");
    }

    const record = {};
    for (const key of ALLOWED_FIELDS) {
        if (event[key] !== undefined) {
            record[key] = key === "targetId" ? event[key].toHexString() : event[key];
        }
    }

    // Awaiting persistence is intentional: callers must not proceed with a
    // sensitive operation if durable audit storage fails.
    const created = await (options.Model || AuditLog).create(
        [record],
        options.session ? { session: options.session } : {}
    );
    return created[0];
};

module.exports = { createAuditEvent, rejectSecretFields };
