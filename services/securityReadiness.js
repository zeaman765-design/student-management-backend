const mongoose = require("mongoose");
const User = require("../models/User");
const Student = require("../models/student");
const Role = require("../models/Role");
const Permission = require("../models/Permission");
const RolePermission = require("../models/RolePermission");
const UserRole = require("../models/UserRole");
const StudentVerification = require("../models/StudentVerification");
const LecturerInvitation = require("../models/LecturerInvitation");
const AuditLog = require("../models/AuditLog");
const { PERMISSIONS, ROLE_PERMISSION_KEYS } = require("./permissionMatrix");

const SECURITY_MODELS = [
    Student, Role, Permission, RolePermission, UserRole,
    StudentVerification, LecturerInvitation, AuditLog
];

// Consumers that need to bind the established readiness set to a separate
// connection receive model names only; the mutable internal array stays private.
const getSecurityReadinessModelNames = () =>
    Object.freeze(SECURITY_MODELS.map((Model) => Model.modelName));

const STUDENT_VERIFICATION_CHALLENGE_INDEX = "student_verification_challenge_unique";

let securityIndexesReady = false;
let securityAuthorizationReady = false;
let studentVerificationReady = false;

const isPlainObject = (value) => value !== null && typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

const stableSerialize = (value) => {
    if (Array.isArray(value)) return "[" + value.map(stableSerialize).join(",") + "]";
    if (!isPlainObject(value)) return JSON.stringify(value);
    return "{" + Object.keys(value).sort().map((key) =>
        JSON.stringify(key) + ":" + stableSerialize(value[key])).join(",") + "}";
};

const sameIndexKeys = (left, right) => isPlainObject(left) && isPlainObject(right) &&
    JSON.stringify(Object.entries(left)) === JSON.stringify(Object.entries(right));

const INDEX_OPTIONS = ["unique", "sparse", "partialFilterExpression", "collation", "expireAfterSeconds"];
const normalizeOption = (options, key) => {
    if (key === "unique" || key === "sparse") return Boolean(options[key]);
    return options[key] === undefined ? null : options[key];
};

// StudentVerification.challengeId is owned by the disabled verification
// feature. Ignore its index in the general security check by its reserved
// name or key, even when the actual index description has incompatible
// options or a malformed name. The feature-specific check below still sees
// and validates the unfiltered index list strictly.
const isVerificationChallengeIndex = (index) => index !== null && typeof index === "object" && (
    index.name === STUDENT_VERIFICATION_CHALLENGE_INDEX ||
    (isPlainObject(index.key) && Object.prototype.hasOwnProperty.call(index.key, "challengeId"))
);

const compareIndexDescriptions = ({ modelName = "Model", expectedIndexes, actualIndexes } = {}) => {
    const issues = [];
    if (!Array.isArray(expectedIndexes) || !Array.isArray(actualIndexes)) {
        return [modelName + " index descriptions are malformed."];
    }
    if (expectedIndexes.length === 0) {
        return [modelName + " has no expected security indexes to verify."];
    }

    const validateDescription = (description, label) => {
        if (!Array.isArray(description) || description.length !== 2 ||
            !isPlainObject(description[0]) || Object.keys(description[0]).length === 0 ||
            !isPlainObject(description[1]) || typeof description[1].name !== "string" ||
            description[1].name.length === 0) {
            issues.push(modelName + " has a malformed " + label + " index description.");
            return false;
        }
        if (Object.entries(description[0]).some(([key, direction]) =>
            !key || ![1, -1, "text", "2d", "2dsphere", "hashed"].includes(direction))) {
            issues.push(modelName + " has a malformed " + label + " index key description.");
            return false;
        }
        for (const option of ["unique", "sparse"]) {
            if (description[1][option] !== undefined && typeof description[1][option] !== "boolean") {
                issues.push(modelName + " has a malformed " + label + " " + option + " option.");
                return false;
            }
        }
        for (const option of ["partialFilterExpression", "collation"]) {
            if (description[1][option] !== undefined && !isPlainObject(description[1][option])) {
                issues.push(modelName + " has a malformed " + label + " " + option + " option.");
                return false;
            }
        }
        if (description[1].expireAfterSeconds !== undefined &&
            (!Number.isFinite(description[1].expireAfterSeconds) || description[1].expireAfterSeconds < 0)) {
            issues.push(modelName + " has a malformed " + label + " TTL option.");
            return false;
        }
        return true;
    };

    const validExpected = expectedIndexes.filter((description) => validateDescription(description, "expected"));
    const validActual = [];
    const actualNames = new Set();
    for (const actual of actualIndexes) {
        if (!isPlainObject(actual) || typeof actual.name !== "string" || !actual.name ||
            !isPlainObject(actual.key) || Object.keys(actual.key).length === 0) {
            issues.push(modelName + " has a malformed actual index description.");
            continue;
        }
        if (actualNames.has(actual.name)) {
            issues.push(modelName + " has duplicate actual index names.");
            continue;
        }
        actualNames.add(actual.name);
        if (Object.entries(actual.key).some(([key, direction]) =>
            !key || ![1, -1, "text", "2d", "2dsphere", "hashed"].includes(direction))) {
            issues.push(modelName + " has a malformed actual index key description.");
            continue;
        }
        let malformedOption = false;
        for (const option of ["unique", "sparse"]) {
            if (actual[option] !== undefined && typeof actual[option] !== "boolean") malformedOption = true;
        }
        for (const option of ["partialFilterExpression", "collation"]) {
            if (actual[option] !== undefined && !isPlainObject(actual[option])) malformedOption = true;
        }
        if (malformedOption || (actual.expireAfterSeconds !== undefined &&
            (!Number.isFinite(actual.expireAfterSeconds) || actual.expireAfterSeconds < 0))) {
            issues.push(modelName + " has malformed actual index options.");
            continue;
        }
        validActual.push(actual);
    }

    const expectedByName = new Map(validExpected.map(([, options]) => [options.name, options]));
    if (expectedByName.size !== validExpected.length) {
        issues.push(modelName + " has duplicate expected index names.");
    }
    for (const actual of validActual) {
        if (actual.expireAfterSeconds !== undefined &&
            (!Number.isFinite(actual.expireAfterSeconds) || actual.expireAfterSeconds < 0 ||
             expectedByName.get(actual.name)?.expireAfterSeconds === undefined)) {
            issues.push(modelName + " has an unexpected or malformed TTL index.");
        }
    }

    for (const [expectedKeys, expectedOptions] of validExpected) {
        const actual = validActual.find((index) => index.name === expectedOptions.name);
        if (!actual) {
            issues.push(modelName + "." + expectedOptions.name + " is missing.");
            continue;
        }
        if (!sameIndexKeys(actual.key, expectedKeys)) {
            issues.push(modelName + "." + expectedOptions.name + " has incompatible keys.");
        }
        for (const option of INDEX_OPTIONS) {
            const expectedValue = normalizeOption(expectedOptions, option);
            const actualValue = normalizeOption(actual, option);
            const matches = option === "partialFilterExpression" || option === "collation"
                ? stableSerialize(actualValue) === stableSerialize(expectedValue)
                : actualValue === expectedValue;
            if (!matches) issues.push(modelName + "." + expectedOptions.name + " has incompatible " + option + ".");
        }
    }
    return issues;
};

// Read-only: this verifies already-present indexes and deliberately never
// creates or repairs an index. A manual, reviewed migration is required first.
const checkSecurityIndexReadiness = async ({
    models = SECURITY_MODELS,
    connectionReadyState = mongoose.connection.readyState
} = {}) => {
    securityIndexesReady = false;
    const issues = [];
    if (connectionReadyState !== 1) {
        return ["Security index readiness cannot be checked while MongoDB is disconnected."];
    }
    if (!Array.isArray(models) || models.length === 0) {
        return ["Security index readiness requires a non-empty model list."];
    }

    for (const Model of models) {
        let actualIndexes;
        try {
            actualIndexes = await Model.collection.indexes();
        } catch (_) {
            issues.push(((Model && Model.modelName) || "Model") + " indexes could not be verified.");
            continue;
        }

        try {
            const expectedIndexes = Model.schema.indexes();
            const verificationModel = Model.modelName === "StudentVerification";
            issues.push(...compareIndexDescriptions({
                modelName: (Model && Model.modelName) || "Model",
                // Challenge binding is a separate, disabled feature. Its
                // index must not take unrelated permission-protected APIs
                // offline while the verification workflow is unprovisioned.
                expectedIndexes: verificationModel
                    ? expectedIndexes.filter(([, options]) => options.name !== STUDENT_VERIFICATION_CHALLENGE_INDEX)
                    : expectedIndexes,
                actualIndexes: verificationModel
                    ? actualIndexes.filter((index) => !isVerificationChallengeIndex(index))
                    : actualIndexes
            }));
        } catch (_) {
            issues.push(((Model && Model.modelName) || "Model") + " index descriptions could not be verified.");
        }
    }

    securityIndexesReady = issues.length === 0;
    return issues;
};

const isSecurityIndexesReady = () => securityIndexesReady;

const checkSecurityAuthorizationReadiness = async ({
    RoleModel = Role,
    PermissionModel = Permission,
    RolePermissionModel = RolePermission,
    AuditModel = AuditLog,
    connectionReadyState = mongoose.connection.readyState,
    auditCollectionAvailable
} = {}) => {
    securityAuthorizationReady = false;
    const issues = [];
    if (connectionReadyState !== 1 || !securityIndexesReady) {
        return ["Authorization readiness requires a connected database and verified security indexes."];
    }
    try {
        const roles = await RoleModel.find({ key: { $in: Object.keys(ROLE_PERMISSION_KEYS) } }).lean();
        const roleByKey = new Map(roles.map((item) => [item.key, item]));
        for (const key of Object.keys(ROLE_PERMISSION_KEYS)) {
            const role = roleByKey.get(key);
            if (!role) {
                issues.push("Required role data is unavailable.");
            } else if (role.active !== true) {
                issues.push("Required role data is inactive.");
            }
        }

        const definitions = new Map(PERMISSIONS.map((item) => [item.key, item]));
        const permissions = await PermissionModel.find({ key: { $in: [...definitions.keys()] } }).lean();
        const permissionByKey = new Map(permissions.map((item) => [item.key, item]));
        for (const [key, definition] of definitions) {
            const actual = permissionByKey.get(key);
            if (!actual || actual.resource !== definition.resource || actual.action !== definition.action) {
                issues.push("Required permission data is unavailable or inconsistent.");
            }
        }

        const mappings = await RolePermissionModel.find({}).lean();
        const roleIdByKey = new Map([...roleByKey].map(([key, item]) => [key, String(item._id)]));
        const permissionIdByKey = new Map([...permissionByKey].map(([key, item]) => [key, String(item._id)]));
        const mappingPairs = new Set(mappings.map((item) => `${String(item.role)}:${String(item.permission)}`));
        const expectedPairs = new Set();
        for (const [roleKey, permissionKeys] of Object.entries(ROLE_PERMISSION_KEYS)) {
            for (const permissionKey of permissionKeys) {
                const roleId = roleIdByKey.get(roleKey);
                const permissionId = permissionIdByKey.get(permissionKey);
                if (roleId && permissionId && !mappingPairs.has(`${roleId}:${permissionId}`)) {
                    issues.push("Required role-permission data is unavailable.");
                }
                if (roleId && permissionId) expectedPairs.add(`${roleId}:${permissionId}`);
            }
        }
        if ([...mappingPairs].some((pair) => !expectedPairs.has(pair))) {
            issues.push("Unexpected role-permission data is present.");
        }

        let auditExists = auditCollectionAvailable;
        if (auditExists === undefined) {
            const db = AuditModel.db && AuditModel.db.db;
            if (!db || typeof db.listCollections !== "function") auditExists = false;
            else auditExists = await db.listCollections({ name: AuditModel.collection.name }).hasNext();
        }
        if (!auditExists) issues.push("Audit storage is unavailable.");
    } catch (_) {
        issues.push("Authorization data could not be verified.");
    }
    securityAuthorizationReady = issues.length === 0;
    return issues;
};

const isSecurityAuthorizationReady = () => securityIndexesReady && securityAuthorizationReady;

// Verification readiness is deliberately separate from general authorization
// readiness. There is no default verifier permission, role mapping, or staff
// assignment. An owner-approved caller must supply the exact permission
// definition, authorized role IDs, and a provisioning check before this can
// ever become ready.
const checkStudentVerificationReadiness = async ({
    VerificationModel = StudentVerification,
    PermissionModel = Permission,
    RolePermissionModel = RolePermission,
    RoleModel = Role,
    connectionReadyState = mongoose.connection.readyState,
    permissionDefinition,
    authorizedRoleIds,
    verifyProvisioning
} = {}) => {
    studentVerificationReady = false;
    const issues = [];
    if (connectionReadyState !== 1) {
        return ["Student verification readiness requires a connected database."];
    }

    try {
        const actualIndexes = await VerificationModel.collection.indexes();
        issues.push(...compareIndexDescriptions({
            modelName: "StudentVerification",
            expectedIndexes: VerificationModel.schema.indexes(),
            actualIndexes
        }));
    } catch (_) {
        issues.push("Student verification indexes could not be verified.");
    }

    const validPermission = permissionDefinition &&
        typeof permissionDefinition.key === "string" && permissionDefinition.key.trim() &&
        typeof permissionDefinition.resource === "string" && permissionDefinition.resource.trim() &&
        typeof permissionDefinition.action === "string" && permissionDefinition.action.trim();
    const roleIds = Array.isArray(authorizedRoleIds)
        ? [...new Set(authorizedRoleIds.filter((id) => typeof id === "string" && id.trim()).map(String))]
        : [];
    if (!validPermission || roleIds.length === 0 || typeof verifyProvisioning !== "function") {
        issues.push("Student verification permission and provisioning configuration are not explicitly confirmed.");
    } else {
        try {
            const permission = await PermissionModel.findOne({ key: permissionDefinition.key }).lean();
            if (!permission || permission.resource !== permissionDefinition.resource ||
                permission.action !== permissionDefinition.action) {
                issues.push("Student verification permission data is unavailable or inconsistent.");
            } else {
                const [roles, mappings] = await Promise.all([
                    RoleModel.find({ _id: { $in: roleIds }, active: true }).lean(),
                    RolePermissionModel.find({ permission: permission._id }).lean()
                ]);
                const activeRoleIds = new Set(roles.map((item) => String(item._id)));
                const actualRoleIds = new Set(mappings.map((item) => String(item.role)));
                if (roleIds.some((id) => !activeRoleIds.has(id)) ||
                    roleIds.some((id) => !actualRoleIds.has(id)) ||
                    [...actualRoleIds].some((id) => !roleIds.includes(id))) {
                    issues.push("Student verification role-permission mappings are unavailable or inconsistent.");
                }
                if (await verifyProvisioning({ permission, roleIds }) !== true) {
                    issues.push("Student verification provisioning is not confirmed.");
                }
            }
        } catch (_) {
            issues.push("Student verification permission or provisioning data could not be verified.");
        }
    }

    studentVerificationReady = issues.length === 0;
    return issues;
};

const isStudentVerificationReady = () => studentVerificationReady;

module.exports = {
    checkSecurityIndexReadiness,
    checkSecurityAuthorizationReadiness,
    getSecurityReadinessModelNames,
    compareIndexDescriptions,
    isSecurityIndexesReady,
    isSecurityAuthorizationReady,
    checkStudentVerificationReadiness,
    isStudentVerificationReady,
    STUDENT_VERIFICATION_CHALLENGE_INDEX
};
