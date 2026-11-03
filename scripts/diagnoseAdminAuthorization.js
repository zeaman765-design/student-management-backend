// Read-only administrator authorization diagnostic.
// Usage:
// node .\\scripts\\diagnoseAdminAuthorization.js --database express --confirm-database express --cluster-host <approved-host> --confirm-cluster-host <approved-host> --user-id <user-object-id>

"use strict";

const mongoose = require("mongoose");

// Loads the project's environment configuration. Do not call the exported
// connection function; this diagnostic opens its own dedicated connection.
require("../config/db");

const { validateMongoUri } = require("../config/runtimeConfig");
const {
    parseConfirmedTarget,
    compareConfiguredMongoTarget
} = require("./ensureFileIndexes");
const { createPermissionService, ROLE_PERMISSION_KEYS } = require("../services/permissionService");
const {
    checkSecurityIndexReadiness,
    checkSecurityAuthorizationReadiness,
    isSecurityAuthorizationReady
} = require("../services/securityReadiness");
const {
    assertApprovedApplicationDatabase
} = require("../config/applicationDatabaseTarget");

const PERMISSION_KEY = "students:read:any";

const sourceModels = {
    User: require("../models/User"),
    Student: require("../models/student"),
    Role: require("../models/Role"),
    Permission: require("../models/Permission"),
    RolePermission: require("../models/RolePermission"),
    UserRole: require("../models/UserRole"),
    StudentVerification: require("../models/StudentVerification"),
    LecturerInvitation: require("../models/LecturerInvitation"),
    AuditLog: require("../models/AuditLog")
};

function readArguments(args) {
    const targetArgs = [];
    let userId;
    let userIdSeen = false;

    for (let index = 0; index < args.length; index += 1) {
        const argument = args[index];
        if (argument === "--user-id") {
            if (userIdSeen || typeof args[index + 1] !== "string" ||
                args[index + 1].startsWith("--")) {
                throw new Error("Invalid diagnostic arguments.");
            }
            userIdSeen = true;
            userId = args[index + 1];
            index += 1;
        } else {
            targetArgs.push(argument);
        }
    }

    if (!userIdSeen || !mongoose.isValidObjectId(userId)) {
        throw new Error("A valid user identifier is required.");
    }

    const target = parseConfirmedTarget(targetArgs);
    try {
        assertApprovedApplicationDatabase(target.databaseName);
    } catch (_) {
        throw new Error("The confirmed application database is invalid.");
    }

    return { target, userId: new mongoose.Types.ObjectId(userId) };
}

function validateConfiguredTarget(target) {
    const uri = process.env.MONGODB_URI;
    validateMongoUri(uri);

    let parsedUri;
    try {
        parsedUri = new URL(uri);
    } catch {
        throw new Error("The configured database target is invalid.");
    }

    if (parsedUri.hash) {
        throw new Error("The configured database target is invalid.");
    }

    // This helper checks the URI database path and host against the explicit
    // confirmations and rejects case-insensitive or repeated dbName overrides.
    const matches = compareConfiguredMongoTarget({
        configuredMongoUri: uri,
        confirmedDatabaseName: target.databaseName,
        confirmedClusterHost: target.clusterHost
    });

    if (!matches.databaseNameMatches || !matches.clusterHostMatches) {
        throw new Error("The configured database target does not match the confirmations.");
    }

    return uri;
}

function bindModel(connection, sourceModel) {
    return connection.model(
        sourceModel.modelName,
        sourceModel.schema,
        sourceModel.collection.name
    );
}

function countExtraDuplicates(values) {
    const counts = new Map();
    for (const value of values) counts.set(value, (counts.get(value) || 0) + 1);
    return [...counts.values()].reduce(
        (total, count) => total + Math.max(0, count - 1),
        0
    );
}

async function inspectAccountAndIntegrity(models, userId) {
    const account = await models.User.findById(userId)
        .select("_id disabledAt authorizationVersion")
        .lean();

    const assignments = await models.UserRole.find({ user: userId })
        .select("role status")
        .lean();
    const activeAssignments = assignments.filter((row) => row.status === "assigned");
    const assignedRoleIds = [
        ...new Map(activeAssignments.map((row) => [String(row.role), row.role])).values()
    ];

    const assignedRoles = assignedRoleIds.length
        ? await models.Role.find({ _id: { $in: assignedRoleIds } })
            .select("_id key active")
            .lean()
        : [];
    const roleById = new Map(assignedRoles.map((role) => [String(role._id), role]));

    const unresolvedAssignedRoleCount = activeAssignments.filter((row) => {
        const role = roleById.get(String(row.role));
        return !role || role.active !== true ||
            !Object.prototype.hasOwnProperty.call(ROLE_PERMISSION_KEYS, role.key);
    }).length;
    const activeSystemAdminAssignments = activeAssignments.filter((row) => {
        const role = roleById.get(String(row.role));
        return role && role.key === "system_admin" && role.active === true;
    });

    const activeAdminRoles = await models.Role.find({
        key: "system_admin",
        active: true
    }).select("_id").lean();
    const permissionRecords = await models.Permission.find({ key: PERMISSION_KEY })
        .select("_id resource action")
        .lean();

    const mappings = activeAdminRoles.length && permissionRecords.length
        ? await models.RolePermission.find({
            role: { $in: activeAdminRoles.map((role) => role._id) },
            permission: { $in: permissionRecords.map((permission) => permission._id) }
        }).select("role permission").lean()
        : [];

    const duplicateAssignedPairCount = countExtraDuplicates(
        activeAssignments.map((row) => String(row.role))
    );
    const duplicateMappingCount = countExtraDuplicates(
        mappings.map((row) => `${String(row.role)}:${String(row.permission)}`)
    );

    const warnings = [];
    if (duplicateAssignedPairCount) warnings.push("duplicate_assigned_role_rows");
    if (unresolvedAssignedRoleCount) warnings.push("inactive_unknown_or_missing_assigned_roles");
    if (activeSystemAdminAssignments.length === 0) warnings.push("no_active_system_admin_assignment_for_account");
    if (activeAdminRoles.length !== 1) warnings.push("system_admin_role_missing_or_ambiguous");
    if (permissionRecords.length !== 1) warnings.push("permission_record_missing_or_ambiguous");
    if (mappings.length === 0) warnings.push("system_admin_permission_mapping_missing");
    if (duplicateMappingCount) warnings.push("duplicate_system_admin_permission_mapping");

    return {
        accountStatus: {
            found: Boolean(account),
            enabled: Boolean(account && !account.disabledAt),
            authorizationVersionPresent: Boolean(
                account && Number.isInteger(account.authorizationVersion)
            )
        },
        dataIntegrity: {
            warnings,
            duplicateAssignedPairCount,
            unresolvedAssignedRoleCount,
            activeSystemAdminRoleCount: activeAdminRoles.length,
            permissionRecordCount: permissionRecords.length,
            matchingMappingCount: mappings.length,
            duplicateMappingCount
        }
    };
}

async function runDiagnostic(args) {
    let stage = "target_validation";
    let connection = null;
    let cleanupFailed = false;
    let failedStage = null;

    const result = {
        status: "incomplete",
        securityIndexReadiness: null,
        authorizationReadiness: null,
        accountStatus: null,
        dataIntegrity: null,
        permissionServiceResult: "not_evaluated",
        sessionStatus: "not assessed; no JWT is read"
    };

    try {
        const { target, userId } = readArguments(args);
        const uri = validateConfiguredTarget(target);

        stage = "connection";
        connection = mongoose.createConnection();
        await connection.openUri(uri, {
            autoIndex: false,
            autoCreate: false
        });

        stage = "connected_database_check";
        if (connection.name !== TARGET_DATABASE ||
            !connection.db || connection.db.databaseName !== TARGET_DATABASE) {
            throw new Error("The connected database does not match the confirmed target.");
        }

        stage = "model_binding";
        const models = Object.fromEntries(
            Object.entries(sourceModels).map(([name, sourceModel]) => [
                name,
                bindModel(connection, sourceModel)
            ])
        );

        const securityModels = [
            models.Student,
            models.Role,
            models.Permission,
            models.RolePermission,
            models.UserRole,
            models.StudentVerification,
            models.LecturerInvitation,
            models.AuditLog
        ];

        stage = "security_index_readiness";
        const securityIndexIssues = await checkSecurityIndexReadiness({
            models: securityModels,
            connectionReadyState: connection.readyState
        });
        result.securityIndexReadiness = {
            ready: securityIndexIssues.length === 0,
            issueCount: securityIndexIssues.length,
            issues: securityIndexIssues
        };

        stage = "authorization_readiness";
        const authorizationIssues = await checkSecurityAuthorizationReadiness({
            RoleModel: models.Role,
            PermissionModel: models.Permission,
            RolePermissionModel: models.RolePermission,
            AuditModel: models.AuditLog,
            connectionReadyState: connection.readyState
        });
        const authorizationReady =
            authorizationIssues.length === 0 && isSecurityAuthorizationReady();
        result.authorizationReadiness = {
            ready: authorizationReady,
            issueCount: authorizationIssues.length,
            issues: authorizationIssues
        };

        stage = "account_and_integrity_reads";
        const accountAndIntegrity = await inspectAccountAndIntegrity(models, userId);
        result.accountStatus = accountAndIntegrity.accountStatus;
        result.dataIntegrity = accountAndIntegrity.dataIntegrity;

        if (authorizationReady) {
            stage = "permission_service_evaluation";
            const permissionService = createPermissionService({
                UserRoleModel: models.UserRole,
                RoleModel: models.Role,
                RolePermissionModel: models.RolePermission,
                PermissionModel: models.Permission,
                StudentModel: models.Student,
                readiness: () => isSecurityAuthorizationReady()
            });
            result.permissionServiceResult = await permissionService.hasPermission(
                userId,
                PERMISSION_KEY
            );
        }

        result.status = "complete";
    } catch {
        failedStage = stage;
    } finally {
        if (connection) {
            try {
                await connection.close();
            } catch {
                cleanupFailed = true;
            }
        }
    }

    result.failedStage = failedStage;
    result.connectionCleanup = connection
        ? (cleanupFailed ? "failed" : "closed")
        : "not opened";

    if (failedStage || cleanupFailed) {
        result.status = "incomplete";
        if (cleanupFailed && !failedStage) result.cleanupFailure = true;
    }

    return result;
}

async function main() {
    const result = await runDiagnostic(process.argv.slice(2));
    console.log(JSON.stringify(result));
    if (result.status !== "complete") process.exitCode = 1;
}

if (require.main === module) {
    main().catch(() => {
        console.log(JSON.stringify({
            status: "incomplete",
            failedStage: "unhandled",
            connectionCleanup: "not available"
        }));
        process.exitCode = 1;
    });
}
