const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const StudentVerification = require("../models/StudentVerification");
const UserRole = require("../models/UserRole");
const { PERMISSIONS, ROLE_PERMISSION_KEYS } = require("../services/permissionMatrix");
const readiness = require("../services/securityReadiness");

const actualIndexesFor = (Model) => Model.schema.indexes().map(([key, options]) => ({
    name: options.name,
    key,
    ...Object.fromEntries(Object.entries(options).filter(([name]) => name !== "name"))
}));

const query = (value) => ({ lean: async () => value });

test("challenge binding fields are optional and legacy verification records remain valid", async () => {
    assert.notEqual(StudentVerification.schema.path("challengeId").options.required, true);
    assert.notEqual(StudentVerification.schema.path("intendedUser").options.required, true);
    assert.equal(StudentVerification.schema.path("intendedUser").options.ref, "User");

    const legacy = new StudentVerification({
        student: new mongoose.Types.ObjectId(),
        codeDigest: "stored-digest",
        issuedAt: new Date("2026-01-01T00:00:00.000Z"),
        expiresAt: new Date("2026-01-01T00:10:00.000Z"),
        issuedBy: new mongoose.Types.ObjectId()
    });
    await legacy.validate();
    assert.equal(legacy.challengeId, undefined);
    assert.equal(legacy.intendedUser, undefined);
    assert.equal(mongoose.connection.readyState, 0);
});

test("challenge identifier index is unique and partial for legacy compatibility", () => {
    const entry = StudentVerification.schema.indexes().find(([, options]) =>
        options.name === readiness.STUDENT_VERIFICATION_CHALLENGE_INDEX);
    assert.ok(entry);
    assert.deepEqual(entry[0], { challengeId: 1 });
    assert.equal(entry[1].unique, true);
    assert.deepEqual(entry[1].partialFilterExpression, { challengeId: { $type: "string" } });
    assert.equal(StudentVerification.schema.options.autoIndex, false);
});

test("verification readiness fails closed for a missing challenge index or unconfirmed configuration", async (t) => {
    const expected = actualIndexesFor(StudentVerification);
    const base = {
        VerificationModel: {
            modelName: "StudentVerification",
            schema: StudentVerification.schema,
            collection: { indexes: async () => expected }
        },
        connectionReadyState: 1
    };

    await t.test("missing challenge index", async () => {
        const legacyVerificationModel = {
            ...base.VerificationModel,
            collection: { indexes: async () => expected.filter((index) =>
                index.name !== readiness.STUDENT_VERIFICATION_CHALLENGE_INDEX) }
        };
        assert.deepEqual(await readiness.checkSecurityIndexReadiness({
            models: [legacyVerificationModel], connectionReadyState: 1
        }), [], "the verification-only index does not block general security-index readiness");

        const issues = await readiness.checkStudentVerificationReadiness({
            ...base,
            VerificationModel: legacyVerificationModel,
            PermissionModel: { findOne: () => query({
                _id: "verification-permission", key: "verification:verify",
                resource: "verification", action: "verify"
            }) },
            RolePermissionModel: { find: () => query([{ role: "approved-role", permission: "verification-permission" }]) },
            RoleModel: { find: () => query([{ _id: "approved-role", active: true }]) },
            permissionDefinition: { key: "verification:verify", resource: "verification", action: "verify" },
            authorizedRoleIds: ["approved-role"],
            verifyProvisioning: async () => true
        });
        assert.ok(issues.some((issue) => /challenge_unique is missing/.test(issue)));
        assert.equal(readiness.isStudentVerificationReady(), false);
    });

    await t.test("missing permission and provisioning confirmation", async () => {
        const issues = await readiness.checkStudentVerificationReadiness(base);
        assert.ok(issues.length > 0);
        assert.equal(readiness.isStudentVerificationReady(), false);
    });

    await t.test("index-list errors", async () => {
        const issues = await readiness.checkStudentVerificationReadiness({
            ...base,
            VerificationModel: {
                ...base.VerificationModel,
                collection: { indexes: async () => { throw new Error("private database detail"); } }
            }
        });
        assert.ok(issues.length > 0);
        assert.equal(readiness.isStudentVerificationReady(), false);
        assert.doesNotMatch(issues.join(" "), /private database detail/);
    });
});

test("general readiness ignores only the verification challenge index", async (t) => {
    const expected = actualIndexesFor(StudentVerification);
    const challenge = expected.find((index) => index.name === readiness.STUDENT_VERIFICATION_CHALLENGE_INDEX);
    const generalCheck = (indexes) => readiness.checkSecurityIndexReadiness({
        models: [{
            modelName: "StudentVerification",
            schema: StudentVerification.schema,
            collection: { indexes: async () => indexes }
        }],
        connectionReadyState: 1
    });

    await t.test("challenge index absent", async () => {
        assert.deepEqual(await generalCheck(expected.filter((index) =>
            index.name !== readiness.STUDENT_VERIFICATION_CHALLENGE_INDEX)), []);
        assert.equal(readiness.isSecurityIndexesReady(), true);
    });

    await t.test("challenge index has unexpected options or malformed description", async () => {
        const wrongOptions = {
            ...challenge,
            unique: false,
            partialFilterExpression: { challengeId: { $type: "number" } },
            expireAfterSeconds: 1
        };
        assert.deepEqual(await generalCheck(expected.map((index) =>
            index.name === readiness.STUDENT_VERIFICATION_CHALLENGE_INDEX ? wrongOptions : index)), []);
        assert.equal(readiness.isSecurityIndexesReady(), true);

        const malformed = { key: { challengeId: 1 }, unique: "not-a-boolean" };
        assert.deepEqual(await generalCheck([...expected.filter((index) =>
            index.name !== readiness.STUDENT_VERIFICATION_CHALLENGE_INDEX), malformed]), []);
        assert.equal(readiness.isSecurityIndexesReady(), true);
    });

    await t.test("other required StudentVerification indexes remain strict", async () => {
        const withoutCooldownIndex = expected.filter((index) => index.name !== "verification_cooldown_lookup");
        const issues = await generalCheck(withoutCooldownIndex);
        assert.ok(issues.some((issue) => /verification_cooldown_lookup is missing/.test(issue)));
        assert.equal(readiness.isSecurityIndexesReady(), false);
    });
});

test("verification-specific readiness strictly rejects missing or malformed challenge indexes", async (t) => {
    const expected = actualIndexesFor(StudentVerification);
    const model = (indexes) => ({
        VerificationModel: {
            modelName: "StudentVerification",
            schema: StudentVerification.schema,
            collection: { indexes: async () => indexes }
        },
        connectionReadyState: 1,
        permissionDefinition: { key: "verification:verify", resource: "verification", action: "verify" },
        authorizedRoleIds: ["approved-role"],
        PermissionModel: { findOne: () => query({ _id: "permission-id", key: "verification:verify", resource: "verification", action: "verify" }) },
        RolePermissionModel: { find: () => query([{ role: "approved-role", permission: "permission-id" }]) },
        RoleModel: { find: () => query([{ _id: "approved-role", active: true }]) },
        verifyProvisioning: async () => true
    });

    await t.test("missing challenge index", async () => {
        const issues = await readiness.checkStudentVerificationReadiness(model(expected.filter((index) =>
            index.name !== readiness.STUDENT_VERIFICATION_CHALLENGE_INDEX)));
        assert.ok(issues.some((issue) => /challenge_unique is missing/.test(issue)));
        assert.equal(readiness.isStudentVerificationReady(), false);
    });

    await t.test("wrong key, uniqueness, and partial filter", async () => {
        const malformed = {
            ...expected.find((index) => index.name === readiness.STUDENT_VERIFICATION_CHALLENGE_INDEX),
            key: { challengeId: -1 },
            unique: false,
            partialFilterExpression: { challengeId: { $type: "number" } }
        };
        const issues = await readiness.checkStudentVerificationReadiness(model(expected.map((index) =>
            index.name === readiness.STUDENT_VERIFICATION_CHALLENGE_INDEX ? malformed : index)));
        assert.ok(issues.some((issue) => /challenge_unique has incompatible keys/.test(issue)));
        assert.ok(issues.some((issue) => /challenge_unique has incompatible unique/.test(issue)));
        assert.ok(issues.some((issue) => /challenge_unique has incompatible partialFilterExpression/.test(issue)));
        assert.equal(readiness.isStudentVerificationReady(), false);
    });
});

test("verification readiness requires exact permission mappings and explicit provisioning", async (t) => {
    const roleId = "owner-approved-academic-role";
    const permission = { _id: "verification-permission", key: "verification:verify", resource: "verification", action: "verify" };
    const options = {
        VerificationModel: {
            modelName: "StudentVerification",
            schema: StudentVerification.schema,
            collection: { indexes: async () => actualIndexesFor(StudentVerification) }
        },
        PermissionModel: { findOne: () => query(permission) },
        RolePermissionModel: { find: () => query([{ role: roleId, permission: permission._id }]) },
        RoleModel: { find: () => query([{ _id: roleId, active: true }]) },
        connectionReadyState: 1,
        permissionDefinition: { key: permission.key, resource: permission.resource, action: permission.action },
        authorizedRoleIds: [roleId],
        verifyProvisioning: async () => true
    };

    await t.test("all checks explicitly confirmed", async () => {
        assert.deepEqual(await readiness.checkStudentVerificationReadiness(options), []);
        assert.equal(readiness.isStudentVerificationReady(), true);
    });

    await t.test("missing role mapping", async () => {
        const issues = await readiness.checkStudentVerificationReadiness({
            ...options,
            RolePermissionModel: { find: () => query([]) }
        });
        assert.ok(issues.length > 0);
        assert.equal(readiness.isStudentVerificationReady(), false);
    });

    await t.test("provisioning not confirmed", async () => {
        const issues = await readiness.checkStudentVerificationReadiness({
            ...options,
            verifyProvisioning: async () => false
        });
        assert.ok(issues.some((issue) => /provisioning is not confirmed/.test(issue)));
        assert.equal(readiness.isStudentVerificationReady(), false);
    });
});

test("verification-only readiness does not change global authorization readiness or grant defaults", async () => {
    const globalIndex = {
        modelName: "GlobalAuthorizationFixture",
        schema: { indexes: () => [[{ marker: 1 }, { name: "marker_index" }]] },
        collection: { indexes: async () => [{ name: "marker_index", key: { marker: 1 } }] }
    };
    assert.deepEqual(await readiness.checkSecurityIndexReadiness({ models: [globalIndex], connectionReadyState: 1 }), []);
    const roles = Object.keys(ROLE_PERMISSION_KEYS).map((key) => ({ _id: `role-${key}`, key, active: true }));
    const permissions = PERMISSIONS.map((item) => ({ ...item, _id: `permission-${item.key}` }));
    const mappings = Object.entries(ROLE_PERMISSION_KEYS).flatMap(([roleKey, keys]) => keys.map((key) => ({
        role: `role-${roleKey}`, permission: `permission-${key}`
    })));
    assert.deepEqual(await readiness.checkSecurityAuthorizationReadiness({
        RoleModel: { find: () => query(roles) },
        PermissionModel: { find: () => query(permissions) },
        RolePermissionModel: { find: () => query(mappings) },
        auditCollectionAvailable: true,
        connectionReadyState: 1
    }), []);
    assert.equal(readiness.isSecurityAuthorizationReady(), true);

    assert.ok((await readiness.checkStudentVerificationReadiness({
        VerificationModel: {
            modelName: "StudentVerification",
            schema: StudentVerification.schema,
            collection: { indexes: async () => actualIndexesFor(StudentVerification) }
        },
        connectionReadyState: 1
    })).length > 0);
    assert.equal(readiness.isStudentVerificationReady(), false);
    assert.equal(readiness.isSecurityAuthorizationReady(), true);
    assert.equal(PERMISSIONS.some((item) => /verif/i.test(item.key)), false);
    assert.equal(Object.values(ROLE_PERMISSION_KEYS).flat().some((key) => /verif/i.test(key)), false);
    assert.equal(UserRole.schema.path("status").options.default, undefined);
    assert.equal(mongoose.connection.readyState, 0);
});
