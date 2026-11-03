"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const securityReadiness = require("../services/securityReadiness");
const { loadSystemAdminBootstrapConfig } = require("../config/systemAdminBootstrapConfig");
const {
    runSystemAdminBootstrap,
    parseArguments,
    validateApplicationTarget,
    validateActorConfirmation,
    getSecurityReadinessModelNames,
    TRANSACTION_OUTCOMES
} = require("../services/systemAdminBootstrapService");
const { createPermissionService } = require("../services/permissionService");
const { PERMISSIONS, ROLE_PERMISSION_KEYS } = require("../services/permissionMatrix");

const objectId = () => new mongoose.Types.ObjectId();
const query = (value) => ({
    session() { return this; },
    select() { return this; },
    lean: async () => value
});

const flags = (targetId, actorId, mode = "--execute") => [
    "--database", "express",
    "--confirm-database", "express",
    "--cluster-host", "mongo.test.invalid",
    "--confirm-cluster-host", "mongo.test.invalid",
    "--user-id", String(targetId),
    "--confirm-user-id", String(targetId),
    "--actor-user-id", String(actorId),
    "--confirm-actor-user-id", String(actorId),
    mode, "yes"
];

const makeFixture = ({
    target = { _id: objectId(), disabledAt: undefined },
    actor = { _id: objectId(), disabledAt: undefined },
    roleId = objectId(),
    roleActive = true,
    roleRows,
    permissionOverride,
    mappingOverride,
    assignments = [],
    auditFailure,
    commitFailure,
    openFailure,
    closeFailure,
    connectedName = "express",
    connectedDatabaseName = "express",
    collectionsExist = true,
    indexIssues = [],
    authorizationIssues = []
} = {}) => {
    const state = {
        target, actor,
        role: { _id: roleId, key: "system_admin", active: roleActive },
        roles: roleRows,
        assignments: [...assignments],
        audits: [],
        nextAssignmentId: objectId(),
        sessionCalls: [],
        markerClaims: 0,
        openUriCalls: [],
        closeCalls: 0,
        boundModelNames: [],
        readinessModelNames: null,
        markerClaimFilter: null
    };

    const permissions = permissionOverride || PERMISSIONS.map((definition) => ({
        _id: objectId(), key: definition.key,
        resource: definition.resource, action: definition.action
    }));
    const permissionIdsByKey = new Map(permissions.map((item) => [item.key, item._id]));
    const mappings = mappingOverride || ROLE_PERMISSION_KEYS.system_admin.map((key) => ({
        role: state.role._id,
        permission: permissionIdsByKey.get(key)
    }));

    const connection = {
        name: "",
        readyState: 0,
        db: {
            databaseName: "",
            listCollections: () => ({ hasNext: async () => collectionsExist })
        },
        async openUri(uri, options) {
            state.openUriCalls.push({ uri, options });
            if (openFailure) throw openFailure;
            this.name = connectedName;
            this.db.databaseName = connectedDatabaseName;
            this.readyState = 1;
            return this;
        },
        model(modelName) {
            state.boundModelNames.push(modelName);
            const model = modelMap[modelName];
            if (!model) throw new Error("unexpected model");
            return model;
        },
        async startSession() {
            const snapshot = {
                assignments: [...state.assignments],
                audits: [...state.audits],
                marker: state.role.initialSystemAdminBootstrap
            };
            return {
                startTransaction() { state.sessionCalls.push("start"); },
                async commitTransaction() {
                    state.sessionCalls.push("commit");
                    if (commitFailure) throw commitFailure;
                },
                async abortTransaction() {
                    state.sessionCalls.push("abort");
                    state.assignments = [...snapshot.assignments];
                    state.audits = [...snapshot.audits];
                    state.role.initialSystemAdminBootstrap = snapshot.marker;
                },
                async endSession() { state.sessionCalls.push("end"); }
            };
        },
        async close() {
            state.closeCalls += 1;
            this.readyState = 0;
            if (closeFailure) throw closeFailure;
        }
    };

    const bind = (modelName, collectionName, methods = {}) => Object.assign(methods, {
        modelName,
        db: connection,
        collection: { name: collectionName }
    });
    const UserModel = bind("User", "users", {
        findById: (id) => query(String(id) === String(actor._id) ? actor :
            String(id) === String(target._id) ? target : null)
    });
    const RoleModel = bind("Role", "roles", {
        find: (filter) => query((state.roles || [state.role]).filter((item) =>
            (filter.key === undefined || item.key === filter.key) &&
            (filter.active === undefined || item.active === filter.active) &&
            (!filter._id?.$in || filter._id.$in.some((id) => String(id) === String(item._id))))),
        findOneAndUpdate: (filter, update) => ({
            lean: async () => {
                state.markerClaims += 1;
                state.markerClaimFilter = filter;
                if (state.role.initialSystemAdminBootstrap != null || state.role.active !== true) return null;
                state.role.initialSystemAdminBootstrap = update.$set.initialSystemAdminBootstrap;
                return state.role;
            }
        })
    });
    const PermissionModel = bind("Permission", "permissions", {
        find: (filter) => query(permissions.filter((item) =>
            filter.key?.$in ? filter.key.$in.includes(item.key) :
                filter._id?.$in ? filter._id.$in.some((id) => String(id) === String(item._id)) : true))
    });
    const RolePermissionModel = bind("RolePermission", "rolepermissions", {
        find: (filter) => query(mappings.filter((item) =>
            filter.role?.$in ? filter.role.$in.some((id) => String(id) === String(item.role)) :
                filter.role === undefined || String(item.role) === String(filter.role)))
    });
    const UserRoleModel = bind("UserRole", "userroles", {
        find: (filter) => query(state.assignments.filter((item) =>
            (filter.user === undefined || String(item.user) === String(filter.user)) &&
            (filter.role === undefined || String(item.role) === String(filter.role)) &&
            (filter.status === undefined || item.status === filter.status))),
        findById: (id) => query(state.assignments.find((item) => String(item._id) === String(id)) || null),
        create: async (documents) => {
            const created = documents.map((item) => ({ _id: state.nextAssignmentId, ...item }));
            state.assignments.push(...created);
            return created;
        }
    });
    const AuditModel = bind("AuditLog", "auditlogs", {
        create: async (documents) => {
            if (auditFailure) throw auditFailure;
            state.audits.push(...documents);
            return documents;
        },
        findOne: (filter) => query(state.audits.find((item) =>
            item.action === filter.action && item.targetType === filter.targetType &&
            String(item.targetId) === String(filter.targetId) &&
            String(item.subjectUserId) === String(filter.subjectUserId) &&
            String(item.roleId) === String(filter.roleId) &&
            String(item.actor) === String(filter.actor) &&
            item.outcome === filter.outcome && item.reason === filter.reason) || null)
    });
    const modelMap = {
        User: UserModel,
        Student: bind("Student", "students"),
        Role: RoleModel,
        Permission: PermissionModel,
        RolePermission: RolePermissionModel,
        UserRole: UserRoleModel,
        StudentVerification: bind("StudentVerification", "studentverifications"),
        LecturerInvitation: bind("LecturerInvitation", "lecturerinvitations"),
        AuditLog: AuditModel
    };

    return { state, connection, modelMap, target, actor, role: state.role, permissions, mappings, indexIssues, authorizationIssues };
};

const envNames = ["MONGODB_URI", "ASTU_SYSTEM_ADMIN_BOOTSTRAP_ENABLED", "ASTU_SYSTEM_ADMIN_BOOTSTRAP_ACTOR_ID"];
const withRun = async (fixture, callback, overrides = {}) => {
    const savedEnv = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
    const originalCreateConnection = mongoose.createConnection;
    const originalIndexCheck = securityReadiness.checkSecurityIndexReadiness;
    const originalAuthorizationCheck = securityReadiness.checkSecurityAuthorizationReadiness;
    const originalAuthorizationReady = securityReadiness.isSecurityAuthorizationReady;
    const connection = fixture.connection;
    connection.model = (name) => fixture.modelMap[name];
    mongoose.createConnection = () => connection;
    securityReadiness.checkSecurityIndexReadiness = async ({ models }) => {
        fixture.state.readinessModelNames = models.map((model) => model.modelName);
        return fixture.indexIssues;
    };
    securityReadiness.checkSecurityAuthorizationReadiness = async () => fixture.authorizationIssues;
    securityReadiness.isSecurityAuthorizationReady = () => fixture.indexIssues.length === 0 && fixture.authorizationIssues.length === 0;

    process.env.MONGODB_URI = overrides.uri === undefined
        ? "mongodb+srv://user:password@mongo.test.invalid/express"
        : overrides.uri;
    if (overrides.enabled === null) delete process.env.ASTU_SYSTEM_ADMIN_BOOTSTRAP_ENABLED;
    else process.env.ASTU_SYSTEM_ADMIN_BOOTSTRAP_ENABLED = overrides.enabled ?? "true";
    if (overrides.actorId === null) delete process.env.ASTU_SYSTEM_ADMIN_BOOTSTRAP_ACTOR_ID;
    else process.env.ASTU_SYSTEM_ADMIN_BOOTSTRAP_ACTOR_ID = overrides.actorId ?? String(fixture.actor._id);
    try {
        return await callback();
    } finally {
        mongoose.createConnection = originalCreateConnection;
        securityReadiness.checkSecurityIndexReadiness = originalIndexCheck;
        securityReadiness.checkSecurityAuthorizationReadiness = originalAuthorizationCheck;
        securityReadiness.isSecurityAuthorizationReady = originalAuthorizationReady;
        for (const name of envNames) {
            if (savedEnv[name] === undefined) delete process.env[name];
            else process.env[name] = savedEnv[name];
        }
    }
};

test("bootstrap config reads only process deployment environment and validates enablement and actor", async () => {
    const oldEnabled = process.env.ASTU_SYSTEM_ADMIN_BOOTSTRAP_ENABLED;
    const oldActor = process.env.ASTU_SYSTEM_ADMIN_BOOTSTRAP_ACTOR_ID;
    try {
        delete process.env.ASTU_SYSTEM_ADMIN_BOOTSTRAP_ENABLED;
        delete process.env.ASTU_SYSTEM_ADMIN_BOOTSTRAP_ACTOR_ID;
        assert.equal(loadSystemAdminBootstrapConfig.length, 0);
        assert.throws(() => loadSystemAdminBootstrapConfig(), { name: "SystemAdminBootstrapConfigError" });
        process.env.ASTU_SYSTEM_ADMIN_BOOTSTRAP_ENABLED = "true";
        assert.throws(() => loadSystemAdminBootstrapConfig(), /actor/);
        process.env.ASTU_SYSTEM_ADMIN_BOOTSTRAP_ACTOR_ID = "not-an-object-id";
        assert.throws(() => loadSystemAdminBootstrapConfig(), /invalid/);
        const actorId = String(objectId()).toUpperCase();
        process.env.ASTU_SYSTEM_ADMIN_BOOTSTRAP_ACTOR_ID = actorId;
        assert.deepEqual(loadSystemAdminBootstrapConfig(), { enabled: true, actorUserId: actorId.toLowerCase() });
    } finally {
        if (oldEnabled === undefined) delete process.env.ASTU_SYSTEM_ADMIN_BOOTSTRAP_ENABLED;
        else process.env.ASTU_SYSTEM_ADMIN_BOOTSTRAP_ENABLED = oldEnabled;
        if (oldActor === undefined) delete process.env.ASTU_SYSTEM_ADMIN_BOOTSTRAP_ACTOR_ID;
        else process.env.ASTU_SYSTEM_ADMIN_BOOTSTRAP_ACTOR_ID = oldActor;
    }
});

test("CLI confirmations, actor comparison, and TLS target validation fail closed", () => {
    const targetId = objectId(), actorId = objectId();
    const args = flags(targetId, actorId);
    assert.equal(parseArguments(args).mode, "execute");
    assert.throws(() => parseArguments([...args, "--help", "yes"]), { code: "ARGUMENTS" });
    assert.throws(() => validateActorConfirmation(parseArguments(args), { enabled: true, actorUserId: String(objectId()) }), { code: "CONFIG" });
    validateActorConfirmation(parseArguments(args), { enabled: true, actorUserId: String(actorId) });

    const targetArgs = ["--database", "express", "--confirm-database", "express",
        "--cluster-host", "mongo.test.invalid", "--confirm-cluster-host", "mongo.test.invalid"];
    const valid = "mongodb+srv://user:password@mongo.test.invalid/express";
    assert.equal(validateApplicationTarget(targetArgs, valid).databaseName, "express");

    const devTargetArgs = ["--database", "astu_dev", "--confirm-database", "astu_dev",
        "--cluster-host", "mongo.test.invalid", "--confirm-cluster-host", "mongo.test.invalid"];
    const validDevUri = "mongodb+srv://user:password@mongo.test.invalid/astu_dev";
    assert.equal(validateApplicationTarget(devTargetArgs, validDevUri).databaseName, "astu_dev");

    const testTargetArgs = ["--database", "astu_batch1_test", "--confirm-database", "astu_batch1_test",
        "--cluster-host", "mongo.test.invalid", "--confirm-cluster-host", "mongo.test.invalid"];
    assert.throws(() => validateApplicationTarget(testTargetArgs, "mongodb+srv://user:password@mongo.test.invalid/astu_batch1_test"), { code: "TARGET" });

    const devArgs = flags(targetId, actorId);
    devArgs[1] = "astu_dev";
    devArgs[3] = "astu_dev";
    assert.equal(parseArguments(devArgs).mode, "execute");

    const testArgs = flags(targetId, actorId);
    testArgs[1] = "astu_batch1_test";
    testArgs[3] = "astu_batch1_test";
    assert.throws(() => parseArguments(testArgs), { code: "ARGUMENTS" });
    for (const uri of [
        "mongodb://user:password@mongo.test.invalid/express",
        "mongodb+srv://user:password@mongo.test.invalid/other",
        "mongodb+srv://user:password@wrong.test.invalid/express",
        "mongodb+srv://user:password@mongo.test.invalid/express?dbName=other",
        "mongodb+srv://user:password@mongo.test.invalid/express?TLS=false",
        "mongodb+srv://user:password@mongo.test.invalid/express?tlsInsecure=true",
        "mongodb+srv://user:password@mongo.test.invalid/express?sslInsecure=true",
        "mongodb+srv://user:password@mongo.test.invalid/express?tlsCAFile=custom.pem",
        "mongodb+srv://user:password@mongo.test.invalid/express?serverName=other.test.invalid",
        "mongodb+srv://user:password@mongo.test.invalid/express#fragment"
    ]) assert.throws(() => validateApplicationTarget(targetArgs, uri), { code: "TARGET" });
    assert.throws(() => validateApplicationTarget(targetArgs, valid.replace("mongo.test.invalid", "other.test.invalid")), { code: "TARGET" });
});

test("invalid targets and missing protected configuration fail before opening a connection", async (t) => {
    await t.test("invalid target cannot be overridden by caller-supplied dependencies", async () => {
        const fixture = makeFixture();
        await withRun(fixture, async () => {
            const badArgs = flags(fixture.target._id, fixture.actor._id);
            badArgs[1] = "other";
            await assert.rejects(runSystemAdminBootstrap(badArgs, {
                connection: fixture.connection,
                models: fixture.modelMap,
                getBootstrapConfig: () => ({ enabled: true, actorUserId: String(fixture.actor._id) })
            }), { code: "ARGUMENTS" });
            assert.equal(fixture.state.openUriCalls.length, 0);
        });
    });
    await t.test("disabled/missing trusted config does not connect", async () => {
        const fixture = makeFixture();
        await withRun(fixture, async () => {
            await assert.rejects(runSystemAdminBootstrap(flags(fixture.target._id, fixture.actor._id)), { code: "CONFIG" });
            assert.equal(fixture.state.openUriCalls.length, 0);
        }, { enabled: null });
    });
    await t.test("configured actor cannot be replaced by CLI identity", async () => {
        const fixture = makeFixture();
        await withRun(fixture, async () => {
            const anotherActor = objectId();
            await assert.rejects(runSystemAdminBootstrap(flags(fixture.target._id, anotherActor)), { code: "CONFIG" });
            assert.equal(fixture.state.openUriCalls.length, 0);
        });
    });
    await t.test("mismatched configured host cannot reach openUri", async () => {
        const fixture = makeFixture();
        await withRun(fixture, async () => {
            await assert.rejects(runSystemAdminBootstrap(flags(fixture.target._id, fixture.actor._id)), { code: "TARGET" });
            assert.equal(fixture.state.openUriCalls.length, 0);
        }, { uri: "mongodb+srv://user:password@wrong.test.invalid/express" });
    });
});

test("direct service invocation owns its connection and ignores caller-supplied overrides", async () => {
    const fixture = makeFixture();
    let untrustedOpenCount = 0;
    const untrustedConnection = { openUri() { untrustedOpenCount += 1; throw new Error("must not be used"); } };
    await withRun(fixture, async () => {
        const result = await runSystemAdminBootstrap(flags(fixture.target._id, fixture.actor._id), {
            connection: untrustedConnection,
            models: {},
            validateTarget: () => true,
            approvedIndexes: []
        });
        assert.equal(result.complete, true);
        assert.equal(fixture.state.openUriCalls.length, 1);
        assert.equal(fixture.state.openUriCalls[0].options.autoIndex, false);
        assert.equal(fixture.state.openUriCalls[0].options.autoCreate, false);
        assert.equal(fixture.state.openUriCalls[0].options.tls, true);
        assert.equal(fixture.state.closeCalls, 1);
        assert.equal(untrustedOpenCount, 0);
    });
});

test("readiness uses precisely the established security model set, not User", async () => {
    const fixture = makeFixture();
    await withRun(fixture, async () => {
        await runSystemAdminBootstrap(flags(fixture.target._id, fixture.actor._id));
        assert.deepEqual(fixture.state.readinessModelNames, getSecurityReadinessModelNames());
        assert.equal(fixture.state.readinessModelNames.includes("User"), false);
        assert.equal(fixture.state.readinessModelNames.length, 8);
    });
});

test("connected database mismatch stops before reads or transaction", async () => {
    const fixture = makeFixture({ connectedName: "other", connectedDatabaseName: "other" });
    await withRun(fixture, async () => {
        await assert.rejects(runSystemAdminBootstrap(flags(fixture.target._id, fixture.actor._id)), { code: "CONNECTED_TARGET_INVALID" });
        assert.equal(fixture.state.boundModelNames.length, 0);
        assert.equal(fixture.state.sessionCalls.length, 0);
    });
});

test("connection errors are sanitized and the owned connection is closed", async () => {
    const fixture = makeFixture({ openFailure: new Error("private driver diagnostic with credentials") });
    await withRun(fixture, async () => {
        await assert.rejects(runSystemAdminBootstrap(flags(fixture.target._id, fixture.actor._id)), (error) => {
            assert.equal(error.code, "CONNECTION_FAILED");
            assert.equal(error.message.includes("private driver"), false);
            return true;
        });
        assert.equal(fixture.state.closeCalls, 1);
    });
});

test("actor and target state and permission mappings are validated before mutation", async (t) => {
    await t.test("disabled target", async () => {
        const fixture = makeFixture({ target: { _id: objectId(), disabledAt: new Date() } });
        await withRun(fixture, async () => {
            await assert.rejects(runSystemAdminBootstrap(flags(fixture.target._id, fixture.actor._id)), { code: "TARGET_DISABLED" });
            assert.equal(fixture.state.assignments.length, 0);
        });
    });
    await t.test("disabled actor", async () => {
        const fixture = makeFixture({ actor: { _id: objectId(), disabledAt: new Date() } });
        await withRun(fixture, async () => {
            await assert.rejects(runSystemAdminBootstrap(flags(fixture.target._id, fixture.actor._id)), { code: "ACTOR_INVALID" });
            assert.equal(fixture.state.assignments.length, 0);
        });
    });
    await t.test("actor and target must differ", async () => {
        const actor = { _id: objectId() };
        const fixture = makeFixture({ target: actor, actor });
        await withRun(fixture, async () => {
            await assert.rejects(runSystemAdminBootstrap(flags(actor._id, actor._id)), { code: "SELF_GRANT" });
            assert.equal(fixture.state.markerClaims, 0);
        });
    });
    await t.test("mapping mismatch", async () => {
        const fixture = makeFixture({ mappingOverride: [] });
        await withRun(fixture, async () => {
            await assert.rejects(runSystemAdminBootstrap(flags(fixture.target._id, fixture.actor._id)), { code: "PERMISSIONS_INVALID" });
            assert.equal(fixture.state.assignments.length, 0);
        });
    });
});

test("duplicate active assignment is rejected and revoked history is preserved", async (t) => {
    await t.test("active assignment", async () => {
        const target = { _id: objectId() };
        const roleId = objectId();
        const fixture = makeFixture({ target, roleId, assignments: [
            { _id: objectId(), user: target._id, role: roleId, status: "assigned" }
        ] });
        await withRun(fixture, async () => {
            await assert.rejects(runSystemAdminBootstrap(flags(target._id, fixture.actor._id)), { code: "ASSIGNMENT_EXISTS" });
            assert.equal(fixture.state.assignments.length, 1);
            assert.equal(fixture.state.markerClaims, 0);
        });
    });
    await t.test("revoked history remains", async () => {
        const target = { _id: objectId() }, actor = { _id: objectId() }, roleId = objectId();
        const oldAssignment = { _id: objectId(), user: target._id, role: roleId, status: "revoked" };
        const fixture = makeFixture({ target, actor, roleId, assignments: [oldAssignment] });
        await withRun(fixture, async () => {
            const result = await runSystemAdminBootstrap(flags(target._id, actor._id));
            assert.equal(result.complete, true);
            assert.equal(fixture.state.assignments.length, 2);
            assert.equal(fixture.state.assignments[0], oldAssignment);
            assert.equal(fixture.state.assignments[1].status, "assigned");
            assert.equal(String(fixture.state.assignments[1].assignedBy), String(actor._id));
        });
    });
});

test("one-time marker claim is conditional and remains consumed after assignment revocation", async () => {
    const fixture = makeFixture();
    await withRun(fixture, async () => {
        const result = await runSystemAdminBootstrap(flags(fixture.target._id, fixture.actor._id));
        assert.equal(result.complete, true);
        assert.deepEqual(fixture.state.markerClaimFilter.initialSystemAdminBootstrap, { $exists: false });
        fixture.state.assignments[0].status = "revoked";
        await assert.rejects(runSystemAdminBootstrap(flags(fixture.target._id, fixture.actor._id)), { code: "BOOTSTRAP_USED" });
        const secondAttempt = await runSystemAdminBootstrap(flags(fixture.target._id, fixture.actor._id, "--verify-only"));
        assert.equal(secondAttempt.bootstrapState, "committed");
        assert.equal(secondAttempt.assignmentStatus, "revoked");
        assert.equal(secondAttempt.complete, false);
        assert.equal(fixture.state.assignments.length, 1);
        assert.equal(fixture.state.markerClaims, 1);
    });
});

test("audit failure rolls back in the stub and is classified as known not committed", async () => {
    const fixture = makeFixture({ auditFailure: new Error("private audit database error") });
    await withRun(fixture, async () => {
        await assert.rejects(runSystemAdminBootstrap(flags(fixture.target._id, fixture.actor._id)), (error) => {
            assert.equal(error.transactionOutcome, TRANSACTION_OUTCOMES.NOT_COMMITTED);
            assert.equal(error.message.includes("private audit"), false);
            return true;
        });
        assert.deepEqual(fixture.state.sessionCalls, ["start", "abort", "end"]);
        assert.equal(fixture.state.assignments.length, 0);
        assert.equal(fixture.state.audits.length, 0);
        assert.equal(fixture.state.role.initialSystemAdminBootstrap, undefined);
    });
});

test("uncertain commit is not retried and produces a safe uncertain result", async () => {
    const fixture = makeFixture({ commitFailure: new Error("private uncertain commit details") });
    await withRun(fixture, async () => {
        await assert.rejects(runSystemAdminBootstrap(flags(fixture.target._id, fixture.actor._id)), (error) => {
            assert.equal(error.code, "OUTCOME_UNCERTAIN");
            assert.equal(error.transactionOutcome, TRANSACTION_OUTCOMES.UNCERTAIN);
            assert.equal(error.message.includes("private uncertain"), false);
            return true;
        });
        assert.equal(fixture.state.sessionCalls.filter((item) => item === "start").length, 1);
        assert.equal(fixture.state.sessionCalls.filter((item) => item === "commit").length, 1);
        assert.equal(fixture.state.sessionCalls.includes("abort"), false);
    });
});

test("success evaluates the production permission service and writes expected audit fields", async () => {
    const fixture = makeFixture();
    await withRun(fixture, async () => {
        const result = await runSystemAdminBootstrap(flags(fixture.target._id, fixture.actor._id));
        assert.equal(result.complete, true);
        const permissionService = createPermissionService({
            UserRoleModel: fixture.modelMap.UserRole,
            RoleModel: fixture.modelMap.Role,
            RolePermissionModel: fixture.modelMap.RolePermission,
            PermissionModel: fixture.modelMap.Permission,
            StudentModel: fixture.modelMap.Student,
            readiness: () => true
        });
        assert.equal(await permissionService.hasPermission(fixture.target._id, "students:read:any"), true);
        assert.equal(fixture.state.audits.length, 1);
        assert.equal(fixture.state.audits[0].action, "role.grant");
        assert.equal(fixture.state.audits[0].targetType, "UserRole");
        assert.equal(String(fixture.state.audits[0].subjectUserId), String(fixture.target._id));
        assert.equal(String(fixture.state.audits[0].roleId), String(fixture.role._id));
        assert.equal(String(fixture.state.audits[0].actor), String(fixture.actor._id));
        assert.equal(fixture.state.audits[0].outcome, "success");
        assert.equal(fixture.state.audits[0].reason, "owner_approved");
    });
});

test("a post-commit connection cleanup failure is never reported as rollback", async () => {
    const fixture = makeFixture({ closeFailure: new Error("private cleanup detail") });
    await withRun(fixture, async () => {
        await assert.rejects(runSystemAdminBootstrap(flags(fixture.target._id, fixture.actor._id)), (error) => {
            assert.equal(error.code, "CLEANUP_AFTER_COMMIT");
            assert.equal(error.transactionOutcome, TRANSACTION_OUTCOMES.COMMITTED);
            assert.equal(error.message.includes("private cleanup"), false);
            return true;
        });
        assert.equal(fixture.state.assignments.length, 1);
        assert.equal(fixture.state.audits.length, 1);
    });
});

test("verify-only reports absent evidence as incomplete and never mutates", async () => {
    const fixture = makeFixture();
    await withRun(fixture, async () => {
        const result = await runSystemAdminBootstrap(flags(fixture.target._id, fixture.actor._id, "--verify-only"));
        assert.equal(result.bootstrapState, "no_evidence_visible");
        assert.equal(result.complete, false);
        assert.equal(fixture.state.sessionCalls.length, 0);
        assert.equal(fixture.state.markerClaims, 0);
        assert.equal(fixture.state.assignments.length, 0);
    });
});
