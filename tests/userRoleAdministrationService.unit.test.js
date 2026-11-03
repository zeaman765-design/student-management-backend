const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const { createUserRoleAdministrationService, _testHooks } = require("../services/userRoleAdministrationService");

const objectId = () => new mongoose.Types.ObjectId();

const query = (value) => {
    const result = {
        select() { return result; },
        session() { return result; },
        lean: async () => value,
        then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); }
    };
    return result;
};

const makeHarness = ({ actor, target, role, lookupFailure, userLockFails = false, transactionRunner } = {}) => {
    const state = {
        transactionCalls: 0,
        auditWrites: 0,
        assignmentWrites: 0
    };
    const lockState = {
        lockCalls: 0,
        lockedId: null,
        lockSession: null
    };
    const failingQuery = () => {
        const result = {
            select() { return result; },
            session() { return result; },
            lean: async () => { throw lookupFailure.error; },
            then(resolve, reject) { return Promise.reject(lookupFailure.error).then(resolve, reject); }
        };
        return result;
    };
    const fails = (lookup) => Boolean(lookupFailure && lookupFailure.lookup === lookup);
    const UserModel = {
        findById: (id) => {
            if (fails("actor") && actor && String(id) === String(actor._id)) return failingQuery();
            if (fails("target") && target && String(id) === String(target._id)) return failingQuery();
            if (actor && String(id) === String(actor._id)) return query(actor);
            if (target && String(id) === String(target._id)) return query(target);
            return query(null);
        },
        acquireReferenceLock: async (id, session) => {
            lockState.lockCalls += 1;
            lockState.lockedId = id;
            lockSession = session;
            lockState.lockSession = session;
            if (userLockFails) return false;
            return true;
        }
    };
    const RoleModel = {
        findOne: () => (fails("role") ? failingQuery() : query(role || null))
    };
    const UserRoleModel = {
        findOne: () => { state.assignmentWrites += 1; throw new Error("assignment lookup must not run"); },
        create: () => { state.assignmentWrites += 1; throw new Error("assignment write must not run"); },
        findOneAndUpdate: () => { state.assignmentWrites += 1; throw new Error("assignment update must not run"); }
    };
    const AuditLogModel = {
        create: () => { state.auditWrites += 1; throw new Error("audit write must not run"); }
    };
    const service = createUserRoleAdministrationService({
        UserModel,
        RoleModel,
        UserRoleModel,
        AuditLogModel,
        connection: {},
        transactionRunner: transactionRunner || (async () => {
            state.transactionCalls += 1;
            throw new Error("transaction must not run");
        })
    });
    return { service, state, lockState };
};

const canonicalRoles = ["student", "system_admin", "lecturer", "academic_staff"];
const activeRole = (key) => ({ _id: objectId(), key, active: true });
const activeUsers = () => {
    const actor = { _id: objectId(), disabledAt: undefined, role: "admin" };
    const target = { _id: objectId(), disabledAt: undefined, role: "user" };
    return { actor, target };
};

const expectRejection = async (operation, statusCode, code) => {
    await assert.rejects(operation, (error) => {
        assert.equal(error.statusCode, statusCode);
        assert.equal(error.code, code);
        return true;
    });
};

test("self-grants and self-revokes are rejected before any database or audit work", async () => {
    const actor = { _id: objectId(), disabledAt: undefined };
    const harness = makeHarness({ actor, target: actor, role: activeRole("student") });

    await expectRejection(
        harness.service.grantRole({ actorId: actor._id, targetUserId: actor._id, roleKey: "student" }),
        409,
        "SELF_GRANT"
    );
    await expectRejection(
        harness.service.revokeRole({
            actorId: actor._id,
            targetUserId: actor._id,
            roleKey: "student",
            reason: "manual_review"
        }),
        409,
        "SELF_REVOKE"
    );

    assert.deepEqual(harness.state, { transactionCalls: 0, auditWrites: 0, assignmentWrites: 0 });
});

test("every canonical role is rejected for grant and revoke under the current policy", async () => {
    for (const roleKey of canonicalRoles) {
        const { actor, target } = activeUsers();
        const harness = makeHarness({ actor, target, role: activeRole(roleKey) });

        await expectRejection(
            harness.service.grantRole({ actorId: actor._id, targetUserId: target._id, roleKey }),
            403,
            "ROLE_NOT_ASSIGNABLE"
        );
        await expectRejection(
            harness.service.revokeRole({
                actorId: actor._id,
                targetUserId: target._id,
                roleKey,
                reason: "manual_review"
            }),
            403,
            "ROLE_NOT_REVOCABLE"
        );

        assert.deepEqual(harness.state, { transactionCalls: 0, auditWrites: 0, assignmentWrites: 0 });
    }
});

test("unknown role keys are rejected without querying roles or writing", async () => {
    const { actor, target } = activeUsers();
    const harness = makeHarness({ actor, target, role: activeRole("student") });

    await expectRejection(
        harness.service.grantRole({ actorId: actor._id, targetUserId: target._id, roleKey: "super_admin" }),
        400,
        "UNKNOWN_ROLE_KEY"
    );
    await expectRejection(
        harness.service.revokeRole({
            actorId: actor._id,
            targetUserId: target._id,
            roleKey: "super_admin",
            reason: "manual_review"
        }),
        400,
        "UNKNOWN_ROLE_KEY"
    );

    assert.deepEqual(harness.state, { transactionCalls: 0, auditWrites: 0, assignmentWrites: 0 });
});

test("missing or disabled actors are rejected without side effects", async () => {
    const { target } = activeUsers();
    const missingActor = makeHarness({ actor: null, target, role: activeRole("student") });

    await expectRejection(
        missingActor.service.grantRole({ actorId: objectId(), targetUserId: target._id, roleKey: "student" }),
        401,
        "ACTOR_NOT_FOUND"
    );

    const disabledActor = { _id: objectId(), disabledAt: new Date("2026-01-01T00:00:00Z") };
    const disabledHarness = makeHarness({ actor: disabledActor, target, role: activeRole("student") });

    await expectRejection(
        disabledHarness.service.revokeRole({
            actorId: disabledActor._id,
            targetUserId: target._id,
            roleKey: "student",
            reason: "manual_review"
        }),
        403,
        "ACTOR_DISABLED"
    );

    assert.deepEqual(missingActor.state, { transactionCalls: 0, auditWrites: 0, assignmentWrites: 0 });
    assert.deepEqual(disabledHarness.state, { transactionCalls: 0, auditWrites: 0, assignmentWrites: 0 });
});

test("missing target users are rejected without side effects", async () => {
    const { actor } = activeUsers();
    const harness = makeHarness({ actor, target: null, role: activeRole("student") });

    await expectRejection(
        harness.service.grantRole({ actorId: actor._id, targetUserId: objectId(), roleKey: "student" }),
        404,
        "TARGET_NOT_FOUND"
    );

    assert.deepEqual(harness.state, { transactionCalls: 0, auditWrites: 0, assignmentWrites: 0 });
});

test("disabled target users are rejected for grants without side effects", async () => {
    const { actor } = activeUsers();
    const target = { _id: objectId(), disabledAt: new Date("2026-01-04T00:00:00Z") };
    const harness = makeHarness({ actor, target, role: activeRole("student") });

    await expectRejection(
        harness.service.grantRole({ actorId: actor._id, targetUserId: target._id, roleKey: "student" }),
        409,
        "TARGET_DISABLED"
    );

    assert.deepEqual(harness.state, { transactionCalls: 0, auditWrites: 0, assignmentWrites: 0 });
});

test("missing and inactive roles are rejected without side effects", async () => {
    const { actor, target } = activeUsers();
    const missingRole = makeHarness({ actor, target, role: null });

    await expectRejection(
        missingRole.service.grantRole({ actorId: actor._id, targetUserId: target._id, roleKey: "student" }),
        404,
        "ROLE_NOT_FOUND"
    );

    const inactiveRole = makeHarness({
        actor,
        target,
        role: { _id: objectId(), key: "student", active: false }
    });

    await expectRejection(
        inactiveRole.service.revokeRole({
            actorId: actor._id,
            targetUserId: target._id,
            roleKey: "student",
            reason: "manual_review"
        }),
        409,
        "ROLE_INACTIVE"
    );

    assert.deepEqual(missingRole.state, { transactionCalls: 0, auditWrites: 0, assignmentWrites: 0 });
    assert.deepEqual(inactiveRole.state, { transactionCalls: 0, auditWrites: 0, assignmentWrites: 0 });
});

test("invalid identifiers, role keys, and revocation reasons are rejected before writes", async () => {
    const { actor, target } = activeUsers();
    const harness = makeHarness({ actor, target, role: activeRole("student") });

    await expectRejection(
        harness.service.grantRole({ actorId: "not-an-id", targetUserId: target._id, roleKey: "student" }),
        400,
        "INVALID_ACTOR_ID"
    );
    await expectRejection(
        harness.service.grantRole({ actorId: actor._id, targetUserId: "not-an-id", roleKey: "student" }),
        400,
        "INVALID_TARGET_ID"
    );
    await expectRejection(
        harness.service.grantRole({ actorId: actor._id, targetUserId: target._id, roleKey: 42 }),
        400,
        "INVALID_ROLE_KEY"
    );
    await expectRejection(
        harness.service.revokeRole({
            actorId: actor._id,
            targetUserId: target._id,
            roleKey: "student",
            reason: "not-approved"
        }),
        400,
        "INVALID_REASON"
    );
    await expectRejection(
        harness.service.revokeRole({
            actorId: actor._id,
            targetUserId: target._id,
            roleKey: "student"
        }),
        400,
        "INVALID_REASON"
    );

    assert.deepEqual(harness.state, { transactionCalls: 0, auditWrites: 0, assignmentWrites: 0 });
});

test("unexpected preflight lookup failures are sanitized and never enter a transaction", async () => {
    const rawMessage = "RAW DRIVER ERROR at C:\\private\\auth; password=hunter2; session=secret";
    for (const operation of ["grant", "revoke"]) {
        for (const lookup of ["actor", "target", "role"]) {
            const { actor, target } = activeUsers();
            const error = new Error(rawMessage);
            error.name = "MongoServerSelectionError";
            const harness = makeHarness({
                actor,
                target,
                role: activeRole("student"),
                lookupFailure: { lookup, error }
            });

            const request = operation === "grant"
                ? harness.service.grantRole({ actorId: actor._id, targetUserId: target._id, roleKey: "student" })
                : harness.service.revokeRole({
                    actorId: actor._id,
                    targetUserId: target._id,
                    roleKey: "student",
                    reason: "manual_review"
                });

            await assert.rejects(request, (publicError) => {
                assert.equal(publicError.statusCode, 503);
                assert.equal(publicError.code, "ROLE_ADMINISTRATION_UNAVAILABLE");
                assert.equal(publicError.message, "The role operation could not be completed");
                assert.equal(publicError.message.includes("RAW DRIVER ERROR"), false);
                assert.equal(publicError.message.includes("hunter2"), false);
                assert.equal(publicError.message.includes("C:\\private"), false);
                assert.equal(publicError.message.includes("session=secret"), false);
                return true;
            });
            assert.deepEqual(harness.state, { transactionCalls: 0, auditWrites: 0, assignmentWrites: 0 });
        }
    }
});

test("legacy User.role labels do not influence the service policy", async () => {
    const actor = { _id: objectId(), disabledAt: undefined, role: "admin" };
    const target = { _id: objectId(), disabledAt: undefined, role: "admin" };
    const harness = makeHarness({ actor, target, role: activeRole("student") });

    await expectRejection(
        harness.service.grantRole({ actorId: actor._id, targetUserId: target._id, roleKey: "student" }),
        403,
        "ROLE_NOT_ASSIGNABLE"
    );
    await expectRejection(
        harness.service.revokeRole({
            actorId: actor._id,
            targetUserId: target._id,
            roleKey: "student",
            reason: "manual_review"
        }),
        403,
        "ROLE_NOT_REVOCABLE"
    );

    assert.deepEqual(harness.state, { transactionCalls: 0, auditWrites: 0, assignmentWrites: 0 });
});


test("grantRole acquires target user reference lock within transaction", async () => {
    const { actor, target } = activeUsers();
    const role = activeRole("student");
    const fakeSession = { id: "test-session" };

    _testHooks.ASSIGNABLE_ROLE_KEYS.add("student");
    try {
        const harness = makeHarness({
            actor,
            target,
            role,
            transactionRunner: async ({ mutate }) => {
                return await mutate(fakeSession);
            }
        });

        // Mutate will attempt UserRoleModel.findOne after acquireReferenceLock.
        // It throws from UserRoleModel.findOne, but after acquireReferenceLock has already run!
        await assert.rejects(
            harness.service.grantRole({ actorId: actor._id, targetUserId: target._id, roleKey: "student" }),
            (err) => {
                assert.equal(harness.lockState.lockCalls, 1);
                assert.equal(String(harness.lockState.lockedId), String(target._id));
                assert.equal(harness.lockState.lockSession, fakeSession);
                return true;
            }
        );
    } finally {
        _testHooks.ASSIGNABLE_ROLE_KEYS.delete("student");
    }
});

test("grantRole fails with 404 when target user reference lock returns false", async () => {
    const { actor, target } = activeUsers();
    const role = activeRole("student");
    const fakeSession = { id: "test-session" };

    _testHooks.ASSIGNABLE_ROLE_KEYS.add("student");
    try {
        const harness = makeHarness({
            actor,
            target,
            role,
            userLockFails: true,
            transactionRunner: async ({ mutate }) => {
                return await mutate(fakeSession);
            }
        });

        await expectRejection(
            harness.service.grantRole({ actorId: actor._id, targetUserId: target._id, roleKey: "student" }),
            404,
            "TARGET_NOT_FOUND"
        );
        assert.equal(harness.lockState.lockCalls, 1);
        assert.equal(String(harness.lockState.lockedId), String(target._id));
    } finally {
        _testHooks.ASSIGNABLE_ROLE_KEYS.delete("student");
    }
});

test("revokeRole fails with 404 when target user reference lock returns false", async () => {
    const { actor, target } = activeUsers();
    const role = activeRole("student");
    const fakeSession = { id: "test-session" };

    _testHooks.MANAGEABLE_ROLE_KEYS.add("student");
    try {
        const harness = makeHarness({
            actor,
            target,
            role,
            userLockFails: true,
            transactionRunner: async ({ mutate }) => {
                return await mutate(fakeSession);
            }
        });

        await expectRejection(
            harness.service.revokeRole({
                actorId: actor._id,
                targetUserId: target._id,
                roleKey: "student",
                reason: "manual_review"
            }),
            404,
            "TARGET_NOT_FOUND"
        );
        assert.equal(harness.lockState.lockCalls, 1);
        assert.equal(String(harness.lockState.lockedId), String(target._id));
    } finally {
        _testHooks.MANAGEABLE_ROLE_KEYS.delete("student");
    }
});
