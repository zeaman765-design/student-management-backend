// This integration file is opt-in only. The guard must execute before dotenv
// or any model/database helper is loaded when the flag is absent. The helper
// still requires the approved test URI/host and an empty disposable database.
const { test } = require("node:test");

const OPT_IN_ENV = "ASTU_RUN_USER_DELETION_INTEGRATION";

if (process.env[OPT_IN_ENV] === "1") {
    runIntegrationTests();
} else {
    test("last-admin deletion integration tests require explicit opt-in", {
        skip: `Set ${OPT_IN_ENV}=1 or use the dedicated npm script.`
    }, () => { });
}

function runIntegrationTests() {
    require("dotenv").config();
    const assert = require("node:assert/strict");

    const User = require("../models/User");
    const Role = require("../models/Role");
    const UserRole = require("../models/UserRole");
    const AuditLog = require("../models/AuditLog");
    const { deleteUser } = require("../controllers/userController");
    const {
        mongoose,
        connectTestDatabase,
        assertSafeConnection,
        trackTestRecord,
        cleanupTestRecords,
        stopAuditTracking
    } = require("./helpers/testDatabase");

    const OPERATION_TIMEOUT_MS = 10000;
    const CLEANUP_TIMEOUT_MS = 5000;
    const activeSessions = new Set();
    const activeOperations = new Set();
    let originalStartSession;

    const withTimeout = (promise, label, timeoutMs = OPERATION_TIMEOUT_MS) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
        Promise.resolve(promise).then(
            (value) => { clearTimeout(timer); resolve(value); },
            (error) => { clearTimeout(timer); reject(error); }
        );
    });

    const trackOperation = (operation) => {
        activeOperations.add(operation);
        const clear = () => activeOperations.delete(operation);
        operation.then(clear, clear);
        return operation;
    };

    const trackSession = (session) => {
        if (!session) return session;
        activeSessions.add(session);
        const originalEndSession = session.endSession;
        session.endSession = async function (...args) {
            activeSessions.delete(session);
            if (typeof originalEndSession === "function") {
                return originalEndSession.apply(this, args);
            }
        };
        return session;
    };

    const abortActiveSessions = async () => {
        for (const session of [...activeSessions]) {
            try {
                if (!session.hasEnded && typeof session.inTransaction === "function" && session.inTransaction()) {
                    await withTimeout(
                        session.abortTransaction(),
                        "aborting pending test transaction",
                        CLEANUP_TIMEOUT_MS
                    ).catch(() => { });
                }
            } catch (_) {
                // The operation's own cleanup still has a chance to settle it.
            }
        }
    };

    const endActiveSessions = async () => {
        await abortActiveSessions();
        for (const session of [...activeSessions]) {
            try {
                if (!session.hasEnded && typeof session.endSession === "function") {
                    await withTimeout(
                        session.endSession(),
                        "ending pending test session",
                        CLEANUP_TIMEOUT_MS
                    ).catch(() => { });
                }
            } catch (_) {
            } finally {
                activeSessions.delete(session);
            }
        }
    };

    const settleActiveOperations = async () => {
        if (activeOperations.size === 0) return;
        await abortActiveSessions();
        const pending = [...activeOperations];
        const results = await Promise.allSettled(pending.map((operation) =>
            withTimeout(operation, "settling pending deletion operation", CLEANUP_TIMEOUT_MS).catch(() => { })));
        if (results.every((result) => result.status === "fulfilled" || result.status === "rejected")) {
            pending.forEach((operation) => activeOperations.delete(operation));
        }
        if (activeOperations.size > 0) {
            throw new Error("A deletion operation did not settle before fixture cleanup");
        }
    };

    const finishTest = async () => {
        await settleActiveOperations();
        await withTimeout(cleanupTestRecords(), "cleaning up test records", CLEANUP_TIMEOUT_MS);
    };

    const isWriteConflict = (error) => Boolean(error) && (
        error.code === 112 ||
        error.codeName === "WriteConflict" ||
        (typeof error.hasErrorLabel === "function" && error.hasErrorLabel("TransientTransactionError"))
    );

    const startTogether = (...args) => {
        const operations = Array.isArray(args[0]) ? args[0] : args;
        const total = operations.length;
        let ready = 0;
        let release;
        let rejectGate;
        const gate = new Promise((resolve, reject) => {
            release = resolve;
            rejectGate = reject;
        });
        gate.catch(() => { });

        const timer = setTimeout(() => {
            rejectGate(new Error(`Concurrent operations did not all reach start gate within ${OPERATION_TIMEOUT_MS}ms`));
        }, OPERATION_TIMEOUT_MS);
        timer.unref?.();

        const run = async (operation) => {
            try {
                ready += 1;
                if (ready === total) {
                    clearTimeout(timer);
                    release();
                }
                await gate;
                return await operation();
            } catch (error) {
                clearTimeout(timer);
                rejectGate(error);
                throw error;
            }
        };

        return Promise.all(operations.map((op) => run(op)));
    };

    const callDelete = (actorId, targetId) => {
        const operation = (async () => {
            const req = {
                params: { id: String(targetId) },
                user: { _id: actorId }
            };
            const res = {
                statusCode: 200,
                body: undefined,
                responded: false,
                status(code) { this.statusCode = code; return this; },
                json(body) { this.body = body; this.responded = true; return this; }
            };
            await deleteUser(req, res, () => {
                throw new Error("deleteUser must not forward an unexpected error in these fixtures");
            });
            return { statusCode: res.statusCode, body: res.body };
        })();
        return trackOperation(operation);
    };

    const makeFixture = async (adminCount) => {
        const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const role = await Role.create({
            key: "system_admin",
            label: "System Administrator",
            active: true
        });
        trackTestRecord(Role, role._id);

        const operator = await User.create({
            name: "Deletion Operator",
            email: `operator-${suffix}@test.invalid`,
            password: "fixture-only",
            role: "user"
        });
        trackTestRecord(User, operator._id);

        const admins = [];
        for (let index = 0; index < adminCount; index += 1) {
            const admin = await User.create({
                name: `Administrator ${index}`,
                email: `admin-${index}-${suffix}@test.invalid`,
                password: "fixture-only",
                role: "user"
            });
            trackTestRecord(User, admin._id);

            const assignment = await UserRole.create({
                user: admin._id,
                role: role._id,
                status: "assigned",
                assignedBy: operator._id
            });
            trackTestRecord(UserRole, assignment._id);
            admins.push(admin);
        }

        return { role, operator, admins };
    };

    const activeAdminCount = async (roleId) => {
        const assignments = await UserRole.find({ role: roleId, status: "assigned" })
            .select("user")
            .lean();
        const userIds = [...new Set(assignments.map((assignment) => String(assignment.user)))];
        return userIds.length
            ? User.countDocuments({ _id: { $in: userIds }, disabledAt: null })
            : 0;
    };

    const successfulAuditCount = async (targets) => AuditLog.countDocuments({
        action: "user.delete",
        targetId: { $in: targets.map((target) => String(target._id)) }
    });

    const assertSafeFailure = (statusCode) => {
        assert.ok([409, 503].includes(statusCode), `expected a safe conflict/unavailable status, got ${statusCode}`);
    };

    test("last-admin deletion protection on a disposable replica set", async (t) => {
        await withTimeout(connectTestDatabase(), "connecting to the disposable test database");
        originalStartSession = User.db.startSession;
        User.db.startSession = async function (...args) {
            return trackSession(await originalStartSession.apply(this, args));
        };
        t.after(async () => {
            try {
                await abortActiveSessions();
                await settleActiveOperations();
                await endActiveSessions();
                await withTimeout(cleanupTestRecords(), "cleaning up test records", CLEANUP_TIMEOUT_MS);
            } finally {
                User.db.startSession = originalStartSession;
                stopAuditTracking();
                await mongoose.disconnect();
            }
        });
        assertSafeConnection();

        await t.test("two admins and two simultaneous deletions leave exactly one admin", async () => {
            const fixture = await makeFixture(2);
            try {
                const [first, second] = await withTimeout(startTogether(
                    () => callDelete(fixture.operator._id, fixture.admins[0]._id),
                    () => callDelete(fixture.operator._id, fixture.admins[1]._id)
                ), "two-admin concurrent deletions");
                const statuses = [first.statusCode, second.statusCode];
                assert.equal(statuses.filter((status) => status === 200).length, 1);
                assertSafeFailure(statuses.find((status) => status !== 200));
                assert.equal(await activeAdminCount(fixture.role._id), 1);
                assert.equal(await successfulAuditCount(fixture.admins), 1);
            } finally {
                await finishTest();
            }
        });

        await t.test("three admins and two simultaneous deletions leave at least one admin", async () => {
            const fixture = await makeFixture(3);
            try {
                const targets = fixture.admins.slice(0, 2);
                const [first, second] = await withTimeout(startTogether(
                    () => callDelete(fixture.operator._id, targets[0]._id),
                    () => callDelete(fixture.operator._id, targets[1]._id)
                ), "three-admin concurrent deletions");
                const successful = [first, second].filter((result) => result.statusCode === 200).length;
                assert.ok(successful === 1 || successful === 2);
                assert.ok(await activeAdminCount(fixture.role._id) >= 1);
                for (let index = 0; index < targets.length; index += 1) {
                    const statusCode = index === 0 ? first.statusCode : second.statusCode;
                    const auditCount = await successfulAuditCount([targets[index]]);
                    if (statusCode === 200) {
                        assert.equal(auditCount, 1, "successful deletion must write exactly one audit event");
                    } else {
                        assert.equal(auditCount, 0, "rejected deletion must not write any audit event");
                    }
                }
            } finally {
                await finishTest();
            }
        });

        await t.test("the same administrator targeted twice is deleted at most once", async () => {
            const fixture = await makeFixture(2);
            const target = fixture.admins[0];
            try {
                const [first, second] = await withTimeout(startTogether(
                    () => callDelete(fixture.operator._id, target._id),
                    () => callDelete(fixture.operator._id, target._id)
                ), "duplicate-target concurrent deletions");
                const statuses = [first.statusCode, second.statusCode];
                assert.equal(statuses.filter((status) => status === 200).length, 1);
                const failedStatus = statuses.find((status) => status !== 200);
                assert.ok([404, 409, 503].includes(failedStatus));
                assert.equal(await activeAdminCount(fixture.role._id), 1);
                assert.equal(await successfulAuditCount([target]), 1);
            } finally {
                await finishTest();
            }
        });

        await t.test("audit persistence failure rolls back deletion and Role update", async () => {
            const fixture = await makeFixture(2);
            const target = fixture.admins[0];
            const roleBefore = await Role.findById(fixture.role._id).lean();
            const originalAuditCreate = AuditLog.create;
            const originalRoleUpdateOne = Role.updateOne;
            let roleLockAttempted = false;

            try {
                Role.updateOne = function (...args) {
                    if (args[2]?.session) roleLockAttempted = true;
                    return originalRoleUpdateOne.apply(this, args);
                };
                AuditLog.create = async () => {
                    throw new Error("fixture audit persistence failure");
                };

                const result = await withTimeout(
                    callDelete(fixture.operator._id, target._id),
                    "audit-failure deletion"
                );
                assert.notEqual(result.statusCode, 200);
                assert.ok(roleLockAttempted, "the guard must write the shared Role document before audit persistence");

                const targetAfter = await User.findById(target._id).lean();
                assert.ok(targetAfter, "target user must remain after the transaction aborts");
                assert.equal(await activeAdminCount(fixture.role._id), 2);
                assert.equal(await successfulAuditCount([target]), 0);

                const roleAfter = await Role.findById(fixture.role._id).lean();
                assert.equal(roleAfter.updatedAt.getTime(), roleBefore.updatedAt.getTime());
            } finally {
                AuditLog.create = originalAuditCreate;
                Role.updateOne = originalRoleUpdateOne;
                await finishTest();
            }
        });

        await t.test("a real Role write conflict cannot delete the target or write success audit", async () => {
            const fixture = await makeFixture(2);
            const target = fixture.admins[0];
            const client = User.db.getClient?.() || mongoose.connection.getClient?.();
            const blocker = trackSession(await withTimeout(mongoose.startSession(), "opening blocker session"));
            const originalRoleUpdateOne = Role.updateOne;

            assert.ok(
                client && typeof client.on === "function" && client.options?.monitorCommands === true,
                "Command monitoring must be supported and enabled (monitorCommands: true) on the test connection to deterministically verify Role write dispatch"
            );

            let resolveRoleWriteAttempt;
            let rejectRoleWriteAttempt;
            const roleWriteAttempted = new Promise((resolve, reject) => {
                resolveRoleWriteAttempt = resolve;
                rejectRoleWriteAttempt = reject;
            });
            roleWriteAttempted.catch(() => { });

            let resolveCommandDispatched;
            const commandDispatched = new Promise((resolve) => {
                resolveCommandDispatched = resolve;
            });
            commandDispatched.catch(() => { });

            const onCommandStarted = (event) => {
                const isTargetRoleUpdate = blockerWriteComplete &&
                    event.commandName === "update" &&
                    event.command?.update === "roles" &&
                    event.command?.updates?.some((u) => {
                        const targetId = u?.q?._id?.$eq ?? u?.q?._id;
                        return String(targetId) === String(fixture.role._id);
                    });
                if (isTargetRoleUpdate) {
                    resolveCommandDispatched();
                }
            };

            let roleWriteObserved = false;
            let blockerWriteComplete = false;
            let roleWriteError;
            let pending;

            try {
                Role.updateOne = function (...args) {
                    const isDeletionWrite = blockerWriteComplete &&
                        args[2]?.session &&
                        args[2].session !== blocker &&
                        String(args[0]?._id) === String(fixture.role._id);

                    if (!isDeletionWrite) {
                        return originalRoleUpdateOne.apply(this, args);
                    }

                    const operation = (async () => {
                        try {
                            return await originalRoleUpdateOne.apply(this, args);
                        } catch (error) {
                            roleWriteError = error;
                            throw error;
                        }
                    })();

                    if (!roleWriteObserved) {
                        roleWriteObserved = true;
                        resolveRoleWriteAttempt();
                    }
                    return operation;
                };

                blocker.startTransaction();
                await withTimeout(Role.updateOne(
                    { _id: fixture.role._id, active: true },
                    { $currentDate: { updatedAt: true } },
                    { session: blocker }
                ), "blocker Role write");

                blockerWriteComplete = true;

                if (client && typeof client.on === "function") {
                    client.on("commandStarted", onCommandStarted);
                }

                pending = callDelete(fixture.operator._id, target._id);

                await withTimeout(roleWriteAttempted, "deletion reaching shared Role write", OPERATION_TIMEOUT_MS);
                await withTimeout(commandDispatched, "deletion update dispatched to MongoDB", OPERATION_TIMEOUT_MS);
                await withTimeout(blocker.commitTransaction(), "blocker commit", OPERATION_TIMEOUT_MS);

                const result = await withTimeout(pending, "write-conflict deletion", OPERATION_TIMEOUT_MS);

                assert.equal(result.statusCode, 409);
                assert.deepEqual(result.body, {
                    message: "The administrator state changed. Retry the request."
                });
                assert.ok(roleWriteError, "the deletion must fail at the shared Role write");
                assert.ok(isWriteConflict(roleWriteError),
                    `expected a MongoDB WriteConflict/TransientTransactionError, got ${roleWriteError?.codeName || roleWriteError?.message}`);

                const targetAfter = await User.findById(target._id).lean();
                assert.ok(targetAfter, "write-conflicted transaction must roll back its deletion");
                assert.equal(await successfulAuditCount([target]), 0);
            } finally {
                if (client && typeof client.removeListener === "function") {
                    client.removeListener("commandStarted", onCommandStarted);
                }
                Role.updateOne = originalRoleUpdateOne;

                try {
                    if (!blocker.hasEnded && blocker.inTransaction()) {
                        await withTimeout(blocker.abortTransaction(), "aborting blocker transaction", CLEANUP_TIMEOUT_MS).catch(() => { });
                    }
                } catch (_) { }

                try {
                    if (!blocker.hasEnded) {
                        await withTimeout(blocker.endSession(), "ending blocker session", CLEANUP_TIMEOUT_MS).catch(() => { });
                    }
                } catch (_) { }

                if (pending) {
                    try {
                        await withTimeout(pending, "settling pending deletion after blocker cleanup", CLEANUP_TIMEOUT_MS).catch(() => { });
                    } catch (_) { }
                }

                await abortActiveSessions();
                await finishTest();
            }
        });
    });
}
