"use strict";

const mongoose = require("mongoose");
const {
    runAuditedTransaction,
    getAuditedTransactionOutcome,
    TRANSACTION_OUTCOMES
} = require("./auditedTransaction");
const { loadSystemAdminBootstrapConfig } = require("../config/systemAdminBootstrapConfig");
const { PERMISSIONS, ROLE_PERMISSION_KEYS } = require("./permissionMatrix");
const { validateMongoUri } = require("../config/runtimeConfig");
const {
    parseConfirmedTarget,
    parseConfiguredMongoTarget,
    normalizeConfirmedHost
} = require("../scripts/ensureFileIndexes");
const securityReadiness = require("./securityReadiness");
const { createPermissionService } = require("./permissionService");
const {
    APPROVED_APPLICATION_DATABASES,
    assertApprovedApplicationDatabase
} = require("../config/applicationDatabaseTarget");

const OBJECT_ID_PATTERN = /^[a-f\d]{24}$/i;
const MODEL_SOURCES = Object.freeze([
    Object.freeze({ modelName: "User", modulePath: "../models/User", collectionName: "users" }),
    Object.freeze({ modelName: "Student", modulePath: "../models/student", collectionName: "students" }),
    Object.freeze({ modelName: "Role", modulePath: "../models/Role", collectionName: "roles" }),
    Object.freeze({ modelName: "Permission", modulePath: "../models/Permission", collectionName: "permissions" }),
    Object.freeze({ modelName: "RolePermission", modulePath: "../models/RolePermission", collectionName: "rolepermissions" }),
    Object.freeze({ modelName: "UserRole", modulePath: "../models/UserRole", collectionName: "userroles" }),
    Object.freeze({ modelName: "StudentVerification", modulePath: "../models/StudentVerification", collectionName: "studentverifications" }),
    Object.freeze({ modelName: "LecturerInvitation", modulePath: "../models/LecturerInvitation", collectionName: "lecturerinvitations" }),
    Object.freeze({ modelName: "AuditLog", modulePath: "../models/AuditLog", collectionName: "auditlogs" })
]);
const MODEL_KEYS = Object.freeze(Object.fromEntries(
    MODEL_SOURCES.map(({ modelName }) => [modelName, `${modelName}Model`])
));
const TARGET_ARGUMENTS = new Set([
    "--database", "--confirm-database", "--cluster-host", "--confirm-cluster-host"
]);
const VALUE_ARGUMENTS = new Set([
    ...TARGET_ARGUMENTS,
    "--user-id", "--confirm-user-id", "--actor-user-id", "--confirm-actor-user-id",
    "--execute", "--verify-only"
]);

class SystemAdminBootstrapError extends Error {
    constructor(code, transactionOutcome) {
        const messages = {
            ARGUMENTS: "Required bootstrap confirmations are missing or invalid.",
            CONFIG: "Trusted bootstrap configuration is missing or invalid.",
            TARGET: "The confirmed application database target or TLS configuration could not be verified.",
            CONNECTION_FAILED: "The confirmed application database connection could not be established.",
            CONNECTED_TARGET_INVALID: "The connected database does not match the confirmed application database.",
            COLLECTION: "A required authorization collection is unavailable.",
            READINESS: "Security or authorization readiness is not satisfied.",
            MODEL_BINDING: "Bootstrap models could not be bound to the confirmed connection.",
            INVALID_TARGET: "The target account identifier is invalid.",
            ACTOR_INVALID: "The configured bootstrap actor is unavailable or disabled.",
            SELF_GRANT: "The bootstrap actor and target account must be different users.",
            TARGET_NOT_FOUND: "The target account is unavailable.",
            TARGET_DISABLED: "The target account is disabled.",
            ROLE_INVALID: "The active system administrator role could not be verified.",
            PERMISSIONS_INVALID: "System administrator permission mappings could not be verified.",
            ASSIGNMENT_EXISTS: "The target account already has an active system administrator assignment.",
            BOOTSTRAP_USED: "The one-time system administrator bootstrap has already been consumed.",
            STATE_INCONSISTENT: "Bootstrap records could not be verified consistently.",
            OUTCOME_UNCERTAIN: "The transaction outcome is uncertain. Do not retry; verify the bootstrap state after database connectivity is restored.",
            TRANSACTION_NOT_COMMITTED: "The transaction did not commit. Review the preflight condition before retrying.",
            POST_COMMIT_VERIFY: "The grant committed, but post-commit verification was incomplete. Do not retry; use verify-only mode.",
            CLEANUP_AFTER_COMMIT: "The grant committed, but connection cleanup failed. Do not retry; use verify-only mode.",
            CLEANUP_FAILED: "The diagnostic connection could not be closed safely.",
            INTERNAL: "Bootstrap failed safely; internal diagnostics were withheld."
        };
        super(messages[code] || messages.INTERNAL);
        this.name = "SystemAdminBootstrapError";
        this.code = code;
        if (transactionOutcome) this.transactionOutcome = transactionOutcome;
    }
}

const fail = (code) => { throw new SystemAdminBootstrapError(code); };

const parseArguments = (args) => {
    if (!Array.isArray(args)) fail("ARGUMENTS");
    const values = Object.create(null);
    const targetArgs = [];
    for (let index = 0; index < args.length; index += 1) {
        const name = args[index];
        if (!VALUE_ARGUMENTS.has(name) || index + 1 >= args.length ||
            typeof args[index + 1] !== "string" || args[index + 1].startsWith("--") ||
            Object.hasOwn(values, name)) {
            fail("ARGUMENTS");
        }
        const value = args[++index];
        values[name] = value;
        if (TARGET_ARGUMENTS.has(name)) targetArgs.push(name, value);
    }

    let confirmedTarget;
    try {
        confirmedTarget = parseConfirmedTarget(targetArgs);
        assertApprovedApplicationDatabase(confirmedTarget.databaseName);
    } catch (_) {
        fail("ARGUMENTS");
    }

    const targetUserId = values["--user-id"];
    const confirmedUserId = values["--confirm-user-id"];
    const actorUserId = values["--actor-user-id"];
    const confirmedActorId = values["--confirm-actor-user-id"];
    if (typeof targetUserId !== "string" || !OBJECT_ID_PATTERN.test(targetUserId) ||
        typeof confirmedUserId !== "string" || targetUserId.toLowerCase() !== confirmedUserId.toLowerCase() ||
        typeof actorUserId !== "string" || !OBJECT_ID_PATTERN.test(actorUserId) ||
        typeof confirmedActorId !== "string" || actorUserId.toLowerCase() !== confirmedActorId.toLowerCase()) {
        fail("ARGUMENTS");
    }

    const execute = values["--execute"] === "yes";
    const verifyOnly = values["--verify-only"] === "yes";
    if (execute === verifyOnly ||
        (values["--execute"] !== undefined && !execute) ||
        (values["--verify-only"] !== undefined && !verifyOnly)) {
        fail("ARGUMENTS");
    }

    return Object.freeze({
        targetArgs: Object.freeze(targetArgs),
        targetUserId: targetUserId.toLowerCase(),
        actorUserId: actorUserId.toLowerCase(),
        mode: execute ? "execute" : "verify-only"
    });
};

const parseStrictBooleanOption = (url, name) => {
    const values = [...url.searchParams.entries()]
        .filter(([key]) => key.toLowerCase() === name)
        .map(([, value]) => value.toLowerCase());
    if (values.length > 1 || (values.length === 1 && !["true", "false"].includes(values[0]))) {
        fail("TARGET");
    }
    return values.length === 0 ? undefined : values[0] === "true";
};

const validateTlsConfiguration = (url) => {
    const queryNames = [...url.searchParams.keys()].map((name) => name.toLowerCase());
    const tlsValues = [...url.searchParams.entries()]
        .filter(([key]) => ["tls", "ssl"].includes(key.toLowerCase()));
    if (tlsValues.length > 1) fail("TARGET");
    const explicitTls = tlsValues.length === 1 ? tlsValues[0][1].toLowerCase() : undefined;
    if (explicitTls !== undefined && !["true", "false"].includes(explicitTls)) fail("TARGET");
    if (explicitTls === "false") fail("TARGET");
    // mongodb+srv enables TLS by default. A standard mongodb URI must explicitly
    // require TLS. The connection options also set tls:true, preventing a URI
    // override from disabling transport encryption.
    if (url.protocol === "mongodb:" && explicitTls !== "true") fail("TARGET");

    for (const option of ["tlsinsecure", "tlsallowinvalidcertificates", "tlsallowinvalidhostnames"]) {
        if (parseStrictBooleanOption(url, option) === true) fail("TARGET");
    }
    // Keep certificate trust anchored to the Node/MongoDB driver's normal
    // system trust store and URI hostname. These overrides are unnecessary
    // for the approved Atlas deployment and complicate that guarantee.
    if (["sslvalidate", "sslinsecure", "tlscafile", "servername"].some((name) => queryNames.includes(name))) {
        fail("TARGET");
    }
};

const validateApplicationTarget = (targetArgs, configuredUri) => {
    let target;
    let configured;
    let parsed;
    try {
        target = parseConfirmedTarget(targetArgs);
        assertApprovedApplicationDatabase(target.databaseName);
        validateMongoUri(configuredUri);
        configured = parseConfiguredMongoTarget(configuredUri);
        parsed = new URL(configuredUri);
    } catch (_) {
        fail("TARGET");
    }
    let confirmedHost;
    try {
        confirmedHost = normalizeConfirmedHost(target.clusterHost);
        validateTlsConfiguration(parsed);
    } catch (_) {
        fail("TARGET");
    }
    if (parsed.hash !== "" || configured.databaseName !== target.databaseName ||
        configured.clusterHost !== confirmedHost) {
        fail("TARGET");
    }
    return Object.freeze({ databaseName: target.databaseName, clusterHost: confirmedHost });
};

const validateActorConfirmation = (parsedArgs, bootstrapConfig) => {
    if (!parsedArgs || !bootstrapConfig || bootstrapConfig.enabled !== true ||
        typeof bootstrapConfig.actorUserId !== "string" ||
        bootstrapConfig.actorUserId.toLowerCase() !== parsedArgs.actorUserId) {
        fail("CONFIG");
    }
};

const resolveBootstrapConfig = () => {
    try {
        return loadSystemAdminBootstrapConfig();
    } catch (_) {
        fail("CONFIG");
    }
};

const bindModels = (connection) => {
    const models = Object.create(null);
    for (const descriptor of MODEL_SOURCES) {
        let SourceModel;
        try {
            SourceModel = require(descriptor.modulePath);
        } catch (_) {
            fail("MODEL_BINDING");
        }
        if (SourceModel.modelName !== descriptor.modelName ||
            SourceModel.collection.name !== descriptor.collectionName) {
            fail("MODEL_BINDING");
        }
        let BoundModel;
        try {
            BoundModel = connection.model(
                descriptor.modelName,
                SourceModel.schema,
                descriptor.collectionName
            );
        } catch (_) {
            fail("MODEL_BINDING");
        }
        if (BoundModel.modelName !== descriptor.modelName ||
            BoundModel.collection?.name !== descriptor.collectionName ||
            BoundModel.db !== connection) {
            fail("MODEL_BINDING");
        }
        models[MODEL_KEYS[descriptor.modelName]] = BoundModel;
    }
    return models;
};

const assertCollectionsExist = async (connection) => {
    for (const descriptor of MODEL_SOURCES) {
        let exists;
        try {
            exists = await connection.db.listCollections(
                { name: descriptor.collectionName }, { nameOnly: true }
            ).hasNext();
        } catch (_) {
            fail("COLLECTION");
        }
        if (!exists) fail("COLLECTION");
    }
};

const checkReadiness = async (models, connection) => {
    const readinessModelNames = securityReadiness.getSecurityReadinessModelNames();
    if (!Array.isArray(readinessModelNames) || readinessModelNames.length === 0) fail("READINESS");
    const readinessModels = readinessModelNames.map((modelName) => {
        const model = models[MODEL_KEYS[modelName]];
        if (!model) fail("READINESS");
        return model;
    });
    const indexIssues = await securityReadiness.checkSecurityIndexReadiness({
        models: readinessModels,
        connectionReadyState: connection.readyState
    });
    if (!Array.isArray(indexIssues) || indexIssues.length !== 0) return false;
    const authorizationIssues = await securityReadiness.checkSecurityAuthorizationReadiness({
        RoleModel: models.RoleModel,
        PermissionModel: models.PermissionModel,
        RolePermissionModel: models.RolePermissionModel,
        AuditModel: models.AuditLogModel,
        connectionReadyState: connection.readyState
    });
    return Array.isArray(authorizationIssues) && authorizationIssues.length === 0 &&
        securityReadiness.isSecurityAuthorizationReady();
};

const findUser = async (Model, id, session) => {
    let query = Model.findById(id).select("_id disabledAt");
    if (typeof query.session === "function") query = query.session(session) || query;
    return query.lean();
};

const modelRows = async (Model, filter, session) => {
    let query = Model.find(filter);
    if (session && typeof query.session === "function") query = query.session(session) || query;
    return query.lean();
};

const verifySystemAdminMappings = async ({ RolePermissionModel, PermissionModel, role, session }) => {
    const expectedKeys = ROLE_PERMISSION_KEYS.system_admin;
    if (!Array.isArray(expectedKeys) || expectedKeys.length === 0 ||
        new Set(expectedKeys).size !== expectedKeys.length) fail("PERMISSIONS_INVALID");
    const definitions = new Map(PERMISSIONS.map((permission) => [permission.key, permission]));
    if (expectedKeys.some((key) => !definitions.has(key))) fail("PERMISSIONS_INVALID");

    const permissions = await modelRows(PermissionModel, { key: { $in: expectedKeys } }, session);
    if (permissions.length !== expectedKeys.length) fail("PERMISSIONS_INVALID");
    const permissionByKey = new Map();
    for (const permission of permissions) {
        const definition = definitions.get(permission.key);
        if (!definition || permissionByKey.has(permission.key) ||
            permission.resource !== definition.resource || permission.action !== definition.action) {
            fail("PERMISSIONS_INVALID");
        }
        permissionByKey.set(permission.key, permission);
    }
    if (expectedKeys.some((key) => !permissionByKey.has(key))) fail("PERMISSIONS_INVALID");

    const expectedPermissionIds = new Set(expectedKeys.map((key) => String(permissionByKey.get(key)._id)));
    const mappings = await modelRows(RolePermissionModel, { role: role._id }, session);
    if (mappings.length !== expectedPermissionIds.size) fail("PERMISSIONS_INVALID");
    const mappedIds = new Set();
    for (const mapping of mappings) {
        if (String(mapping.role) !== String(role._id) ||
            !expectedPermissionIds.has(String(mapping.permission)) ||
            mappedIds.has(String(mapping.permission))) fail("PERMISSIONS_INVALID");
        mappedIds.add(String(mapping.permission));
    }
    if (mappedIds.size !== expectedPermissionIds.size) fail("PERMISSIONS_INVALID");
};

const requireObjectId = (value, code = "INVALID_TARGET") => {
    if (typeof value !== "string" || !OBJECT_ID_PATTERN.test(value)) fail(code);
    return new mongoose.Types.ObjectId(value);
};

const grant = async ({ connection, models, targetUserId, actorId }) => {
    if (String(actorId) === String(targetUserId)) fail("SELF_GRANT");
    await runAuditedTransaction({
        connection,
        auditModel: models.AuditLogModel,
        onCleanupError: () => console.error("Bootstrap transaction session cleanup failed."),
        mutate: async (session) => {
            const actor = await findUser(models.UserModel, actorId, session);
            if (!actor || actor.disabledAt) fail("ACTOR_INVALID");
            const target = await findUser(models.UserModel, targetUserId, session);
            if (!target) fail("TARGET_NOT_FOUND");
            if (target.disabledAt) fail("TARGET_DISABLED");

            const roles = await modelRows(models.RoleModel, { key: "system_admin" }, session);
            if (roles.length !== 1 || roles[0].active !== true) fail("ROLE_INVALID");
            const role = roles[0];
            if (role.initialSystemAdminBootstrap != null) fail("BOOTSTRAP_USED");
            await verifySystemAdminMappings({
                RolePermissionModel: models.RolePermissionModel,
                PermissionModel: models.PermissionModel,
                role,
                session
            });

            const activeAssignments = await modelRows(models.UserRoleModel, {
                user: targetUserId,
                role: role._id,
                status: "assigned"
            }, session);
            if (activeAssignments.length > 0) fail("ASSIGNMENT_EXISTS");

            const completedAt = new Date();
            if (Number.isNaN(completedAt.getTime())) fail("INTERNAL");
            const [assignment] = await models.UserRoleModel.create([{
                user: targetUserId,
                role: role._id,
                status: "assigned",
                assignedAt: completedAt,
                assignedBy: actorId
            }], { session });
            if (!assignment || !(assignment._id instanceof mongoose.Types.ObjectId)) fail("STATE_INCONSISTENT");

            let claimQuery = models.RoleModel.findOneAndUpdate({
                _id: role._id,
                key: "system_admin",
                active: true,
                initialSystemAdminBootstrap: { $exists: false }
            }, {
                $set: {
                    initialSystemAdminBootstrap: {
                        targetUser: targetUserId,
                        roleAssignment: assignment._id,
                        actor: actorId,
                        completedAt
                    }
                }
            }, { new: true, runValidators: true, session });
            if (typeof claimQuery.lean === "function") claimQuery = claimQuery.lean();
            if (!await claimQuery) fail("BOOTSTRAP_USED");

            return { assignmentId: assignment._id, targetUserId, roleId: role._id, actorId };
        },
        auditEvent: (result) => ({
            actor: result.actorId,
            action: "role.grant",
            targetType: "UserRole",
            targetId: result.assignmentId,
            subjectUserId: result.targetUserId,
            roleId: result.roleId,
            outcome: "success",
            reason: "owner_approved"
        })
    });
};

const inspect = async ({ models, targetUserId, actorId }) => {
    const roles = await modelRows(models.RoleModel, { key: "system_admin" });
    if (roles.length !== 1) return Object.freeze({ status: "inconsistent" });
    const role = roles[0];
    const marker = role.initialSystemAdminBootstrap;
    if (marker == null) return Object.freeze({ status: "no_evidence_visible" });
    if (String(marker.targetUser) !== String(targetUserId)) {
        return Object.freeze({ status: "consumed_for_another_target" });
    }
    if (String(marker.actor) !== String(actorId) ||
        !(marker.roleAssignment instanceof mongoose.Types.ObjectId) ||
        !(marker.completedAt instanceof Date) || Number.isNaN(marker.completedAt.getTime())) {
        return Object.freeze({ status: "inconsistent" });
    }

    const assignment = await models.UserRoleModel.findById(marker.roleAssignment).lean();
    const audit = await models.AuditLogModel.findOne({
        actor: actorId,
        action: "role.grant",
        targetType: "UserRole",
        targetId: marker.roleAssignment.toHexString(),
        subjectUserId: targetUserId,
        roleId: role._id,
        outcome: "success",
        reason: "owner_approved"
    }).lean();
    if (!assignment || !audit ||
        String(assignment.user) !== String(targetUserId) ||
        String(assignment.role) !== String(role._id) ||
        String(assignment.assignedBy) !== String(actorId) ||
        !["assigned", "revoked"].includes(assignment.status)) {
        return Object.freeze({ status: "inconsistent" });
    }
    return Object.freeze({ status: "committed", assignmentStatus: assignment.status });
};

const createPermissionEvaluator = (models) => createPermissionService({
    UserRoleModel: models.UserRoleModel,
    RoleModel: models.RoleModel,
    RolePermissionModel: models.RolePermissionModel,
    PermissionModel: models.PermissionModel,
    StudentModel: models.StudentModel,
    readiness: () => securityReadiness.isSecurityAuthorizationReady()
});

const sanitizeExecutionError = (error) => {
    const outcome = getAuditedTransactionOutcome(error);
    if (error instanceof SystemAdminBootstrapError) {
        if (outcome === TRANSACTION_OUTCOMES.UNCERTAIN) {
            return new SystemAdminBootstrapError(error.code === "INTERNAL" ? "OUTCOME_UNCERTAIN" : error.code, outcome);
        }
        if (outcome === TRANSACTION_OUTCOMES.NOT_COMMITTED) {
            return new SystemAdminBootstrapError(error.code, outcome);
        }
        return error;
    }
    if (outcome === TRANSACTION_OUTCOMES.UNCERTAIN) {
        return new SystemAdminBootstrapError("OUTCOME_UNCERTAIN", outcome);
    }
    if (outcome === TRANSACTION_OUTCOMES.NOT_COMMITTED) {
        return new SystemAdminBootstrapError("TRANSACTION_NOT_COMMITTED", outcome);
    }
    return new SystemAdminBootstrapError("INTERNAL");
};

const runSystemAdminBootstrap = async (args = process.argv.slice(2)) => {
    const parsedArgs = parseArguments(args);
    const bootstrapConfig = resolveBootstrapConfig();
    validateActorConfirmation(parsedArgs, bootstrapConfig);

    let validatedTarget;
    try {
        const configuredUri = process.env.MONGODB_URI;
        validatedTarget = validateApplicationTarget(parsedArgs.targetArgs, configuredUri);
        validatedTarget = Object.freeze({ ...validatedTarget, connectionUri: configuredUri });
    } catch (_) {
        fail("TARGET");
    }
    const targetUserId = requireObjectId(parsedArgs.targetUserId);
    const actorId = requireObjectId(bootstrapConfig.actorUserId, "CONFIG");

    let connection;
    let connectionValidated = false;
    let committed = false;
    let result;
    let failure;
    try {
        connection = mongoose.createConnection();
        await connection.openUri(validatedTarget.connectionUri, {
            autoIndex: false,
            autoCreate: false,
            tls: true
        });
        if (connection.name !== validatedTarget.databaseName || connection.db?.databaseName !== validatedTarget.databaseName ||
            connection.readyState !== 1) fail("CONNECTED_TARGET_INVALID");
        connectionValidated = true;

        const models = bindModels(connection);
        await assertCollectionsExist(connection);
        const ready = await checkReadiness(models, connection);
        if (parsedArgs.mode === "execute" && !ready) fail("READINESS");

        if (parsedArgs.mode === "execute") {
            try {
                await grant({ connection, models, targetUserId, actorId });
                committed = true;
            } catch (error) {
                throw sanitizeExecutionError(error);
            }
        }

        const state = await inspect({ models, targetUserId, actorId });
        let permissionAllowed = null;
        if (ready) {
            try {
                permissionAllowed = await createPermissionEvaluator(models)
                    .hasPermission(targetUserId, "students:read:any");
            } catch (_) {
                if (committed) fail("POST_COMMIT_VERIFY");
                fail("INTERNAL");
            }
        }
        if (parsedArgs.mode === "execute" &&
            (state.status !== "committed" || state.assignmentStatus !== "assigned" || permissionAllowed !== true)) {
            fail("POST_COMMIT_VERIFY");
        }
        if (parsedArgs.mode === "verify-only" &&
            (state.status === "inconsistent" || state.status === "no_evidence_visible" ||
                state.assignmentStatus !== "assigned" || !ready || permissionAllowed !== true)) {
            result = Object.freeze({
                mode: parsedArgs.mode,
                bootstrapState: state.status,
                assignmentStatus: state.assignmentStatus || "unverified",
                authorizationReadiness: ready ? "ready" : "incomplete",
                studentsReadAny: permissionAllowed === null ? "unavailable" : permissionAllowed ? "allowed" : "denied",
                complete: false
            });
        } else {
            result = Object.freeze({
                mode: parsedArgs.mode,
                bootstrapState: state.status,
                assignmentStatus: state.assignmentStatus || "unverified",
                authorizationReadiness: ready ? "ready" : "incomplete",
                studentsReadAny: permissionAllowed === null ? "unavailable" : permissionAllowed ? "allowed" : "denied",
                complete: true
            });
        }
    } catch (error) {
        if (committed && !(error instanceof SystemAdminBootstrapError)) {
            failure = new SystemAdminBootstrapError("POST_COMMIT_VERIFY", TRANSACTION_OUTCOMES.COMMITTED);
        } else if (!connectionValidated && !(error instanceof SystemAdminBootstrapError)) {
            failure = new SystemAdminBootstrapError("CONNECTION_FAILED");
        } else {
            failure = error instanceof SystemAdminBootstrapError ? error : sanitizeExecutionError(error);
        }
    } finally {
        if (connection) {
            try {
                await connection.close();
            } catch (_) {
                if (!failure) failure = new SystemAdminBootstrapError(committed ? "CLEANUP_AFTER_COMMIT" : "CLEANUP_FAILED",
                    committed ? TRANSACTION_OUTCOMES.COMMITTED : undefined);
            }
        }
    }

    if (failure) throw failure;
    return result;
};

module.exports = {
    runSystemAdminBootstrap,
    parseArguments,
    validateApplicationTarget,
    validateActorConfirmation,
    SystemAdminBootstrapError,
    getAuditedTransactionOutcome,
    TRANSACTION_OUTCOMES,
    getSecurityReadinessModelNames: securityReadiness.getSecurityReadinessModelNames
};
