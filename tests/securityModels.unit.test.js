const assert = require("node:assert/strict");
const { test } = require("node:test");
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
const {
    checkSecurityIndexReadiness,
    compareIndexDescriptions,
    isSecurityIndexesReady
} = require("../services/securityReadiness");

test("Stage 1 schemas preserve legacy fields and add only optional user/student fields", () => {
    assert.deepEqual(User.schema.path("role").enumValues, ["user", "admin"]);
    assert.equal(User.schema.path("disabledAt").options.default, undefined);
    assert.equal(User.schema.path("authorizationVersion").options.default, undefined);
    for (const field of ["studentNumber", "linkedUser", "identityVerifiedAt", "identityVerifiedBy"]) {
        assert.equal(Student.schema.path(field).options.default, undefined);
    }
    assert.equal(Student.schema.path("studentNumber").options.unique, undefined,
        "Student number uniqueness is deferred pending canonicalization and legacy review");
});

test("security models use strict fields, no automatic index creation, and explicit role history", () => {
    for (const Model of [Role, Permission, RolePermission, UserRole, StudentVerification, LecturerInvitation, AuditLog]) {
        assert.equal(Model.schema.options.strict, "throw", `${Model.modelName} must reject unknown fields`);
        assert.equal(Model.schema.options.autoIndex, false, `${Model.modelName} must not build indexes automatically`);
    }
    assert.deepEqual(UserRole.schema.path("status").enumValues, ["assigned", "revoked"]);
    assert.equal(UserRole.schema.path("status").options.default, undefined,
        "A role assignment must not become active through a default status");
    const activeAssignmentIndex = UserRole.schema.indexes().find(([, options]) => options.name === "one_active_user_role");
    assert.ok(activeAssignmentIndex);
    assert.deepEqual(activeAssignmentIndex[1].partialFilterExpression, { status: "assigned" });
    assert.equal(StudentVerification.schema.path("failedAttempts").options.max, 5);
    assert.equal(StudentVerification.schema.indexes().some(([, options]) => options.expireAfterSeconds !== undefined), false,
        "Verification history must not be removed by TTL");
    assert.equal(LecturerInvitation.schema.indexes().some(([, options]) => options.expireAfterSeconds !== undefined), false,
        "Invitation history must not be removed by TTL");
    assert.equal(mongoose.connection.readyState, 0, "Schema tests must not connect to MongoDB");
});

test("strict security models reject unapproved credential fields", () => {
    assert.throws(() => new AuditLog({
        action: "student.verify", targetType: "Student", outcome: "success", rawCode: "123456"
    }), /rawCode/);
});

test("security index readiness stays false unless connected index checks succeed", async () => {
    assert.equal(mongoose.connection.readyState, 0);
    assert.equal(isSecurityIndexesReady(), false);
    const issues = await checkSecurityIndexReadiness();
    assert.ok(issues.length > 0);
    assert.equal(isSecurityIndexesReady(), false);
    assert.equal(mongoose.connection.readyState, 0, "Readiness check must not connect by itself");
});

const expectedIndexDescriptions = [
    [{ account: 1, active: 1 }, {
        name: "account_active_unique",
        unique: true,
        sparse: true,
        partialFilterExpression: { active: true, kind: "staff" },
        collation: { locale: "en", strength: 2 }
    }],
    [{ expiresAt: 1 }, { name: "expiry_ttl", expireAfterSeconds: 600 }]
];

const matchingActualIndexDescriptions = [
    {
        name: "account_active_unique",
        key: { account: 1, active: 1 },
        unique: true,
        sparse: true,
        partialFilterExpression: { kind: "staff", active: true },
        collation: { strength: 2, locale: "en" }
    },
    { name: "expiry_ttl", key: { expiresAt: 1 }, expireAfterSeconds: 600 }
];

test("security readiness accepts exact expected index descriptions", async () => {
    assert.deepEqual(compareIndexDescriptions({
        modelName: "Fixture",
        expectedIndexes: expectedIndexDescriptions,
        actualIndexes: matchingActualIndexDescriptions
    }), []);

    const model = {
        modelName: "Fixture",
        schema: { indexes: () => expectedIndexDescriptions },
        collection: { indexes: async () => matchingActualIndexDescriptions }
    };
    assert.deepEqual(await checkSecurityIndexReadiness({ models: [model], connectionReadyState: 1 }), []);
    assert.equal(isSecurityIndexesReady(), true);
});

test("security readiness rejects missing indexes, malformed descriptions, and mismatched index options", async (t) => {
    const cases = [
        ["missing index", matchingActualIndexDescriptions.slice(1)],
        ["wrong keys", [
            { ...matchingActualIndexDescriptions[0], key: { account: 1, active: -1 } },
            matchingActualIndexDescriptions[1]
        ]],
        ["wrong unique option", [
            { ...matchingActualIndexDescriptions[0], unique: false },
            matchingActualIndexDescriptions[1]
        ]],
        ["wrong sparse option", [
            { ...matchingActualIndexDescriptions[0], sparse: false },
            matchingActualIndexDescriptions[1]
        ]],
        ["wrong partial filter", [
            { ...matchingActualIndexDescriptions[0], partialFilterExpression: { active: false } },
            matchingActualIndexDescriptions[1]
        ]],
        ["wrong collation", [
            { ...matchingActualIndexDescriptions[0], collation: { locale: "fr", strength: 2 } },
            matchingActualIndexDescriptions[1]
        ]],
        ["wrong TTL duration", [
            matchingActualIndexDescriptions[0],
            { ...matchingActualIndexDescriptions[1], expireAfterSeconds: 3600 }
        ]],
        ["malformed actual description", [null]],
        ["unexpected TTL index", [
            ...matchingActualIndexDescriptions,
            { name: "unexpected_ttl", key: { createdAt: 1 }, expireAfterSeconds: 60 }
        ]]
    ];

    for (const [label, actualIndexes] of cases) {
        await t.test(label, async () => {
            const model = {
                modelName: "Fixture",
                schema: { indexes: () => expectedIndexDescriptions },
                collection: { indexes: async () => actualIndexes }
            };
            const issues = await checkSecurityIndexReadiness({ models: [model], connectionReadyState: 1 });
            assert.ok(issues.length > 0);
            assert.equal(isSecurityIndexesReady(), false);
        });
    }
});

test("security readiness fails closed on index-list errors and empty model lists", async () => {
    const failedModel = {
        modelName: "Unavailable",
        schema: { indexes: () => [] },
        collection: { indexes: async () => { throw new Error("offline fixture error"); } }
    };
    assert.ok((await checkSecurityIndexReadiness({ models: [failedModel], connectionReadyState: 1 })).length > 0);
    assert.equal(isSecurityIndexesReady(), false);
    assert.ok((await checkSecurityIndexReadiness({ models: [], connectionReadyState: 1 })).length > 0);
    assert.equal(isSecurityIndexesReady(), false);
});

test("UserRole validates explicit status and consistent revocation metadata", async () => {
    const base = {
        user: new mongoose.Types.ObjectId(),
        role: new mongoose.Types.ObjectId(),
        assignedBy: new mongoose.Types.ObjectId()
    };
    await assert.rejects(new UserRole(base).validate(), /status/,
        "Missing status must fail");
    await assert.rejects(new UserRole({ ...base, status: "pending" }).validate(), /status/,
        "Unsupported status must fail");
    await assert.rejects(new UserRole({ ...base, status: "revoked" }).validate(), /revokedAt/);
    await assert.rejects(new UserRole({ ...base, status: "revoked", revokedAt: new Date() }).validate(), /revokedBy/);

    const assignedWithRevocation = new UserRole({
        ...base, status: "assigned", revokedAt: new Date(), revokedBy: new mongoose.Types.ObjectId()
    });
    await assert.rejects(assignedWithRevocation.validate(), /revokedAt|revokedBy/);
    await new UserRole({
        ...base, status: "revoked", revokedAt: new Date(), revokedBy: new mongoose.Types.ObjectId()
    }).validate();
});

test("AuditLog validation enforces required fields and enums while accepting allowed optional fields", async () => {
    await assert.rejects(new AuditLog({}).validate(), (error) => {
        assert.ok(error.errors.action);
        assert.ok(error.errors.targetType);
        assert.ok(error.errors.outcome);
        return true;
    });

    await assert.rejects(new AuditLog({
        action: "role.grant", targetType: "User", outcome: "maybe"
    }).validate(), (error) => Boolean(error.errors.outcome));

    const valid = new AuditLog({
        actor: new mongoose.Types.ObjectId(),
        action: "role.grant",
        targetType: "User",
        targetId: new mongoose.Types.ObjectId().toString(),
        outcome: "success",
        reason: "owner_approved",
        requestId: "3b241101-e2bb-4255-8caf-4136c566a962"
    });
    await valid.validate();
    assert.throws(() => new AuditLog({
        action: "role.grant", targetType: "User", outcome: "success", unexpected: true
    }), /unexpected/);
});
