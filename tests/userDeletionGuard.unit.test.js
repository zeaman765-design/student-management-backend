const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const User = require("../models/User");
const Role = require("../models/Role");
const UserRole = require("../models/UserRole");
const AuditLog = require("../models/AuditLog");
const Student = require("../models/student");
const { deleteUser } = require("../controllers/userController");

const replace = (target, key, value) => {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, writable: true, value });
    return () => {
        if (descriptor) Object.defineProperty(target, key, descriptor);
        else delete target[key];
    };
};

const query = (rows) => {
    const result = {
        select() { return result; },
        session() { return result; },
        lean: async () => rows
    };
    return result;
};

const response = () => ({
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
});

const makeHarness = ({
    actorId = new mongoose.Types.ObjectId(),
    targetId = new mongoose.Types.ObjectId(),
    deletedUser,
    targetAssignments = [],
    adminRole = null,
    remainingAssignments = [],
    activeAdminCount = 0,
    auditError = null,
    roleLockError = null,
    linkedStudent = null,
    lockSucceeds = true
} = {}) => {
    const events = [];
    const session = {
        startTransaction() { events.push("start"); },
        async abortTransaction() { events.push("abort"); },
        async commitTransaction() { events.push("commit"); },
        async endSession() { events.push("end"); }
    };
    const userRecord = deletedUser === null ? null : (deletedUser || {
        _id: targetId,
        role: "user",
        disabledAt: undefined
    });

    const restores = [
        replace(User.db, "startSession", async () => session),
        replace(User, "acquireReferenceLock", async (id, s) => {
            events.push("lock");
            assert.equal(String(id), String(targetId));
            assert.equal(s, session);
            return lockSucceeds;
        }),
        replace(User, "findById", (id) => {
            events.push("targetLookup");
            assert.equal(String(id), String(targetId));
            return query(userRecord);
        }),
        replace(User, "findByIdAndDelete", async (id, options) => {
            events.push("delete");
            assert.equal(String(id), String(targetId));
            assert.equal(options.session, session);
            return userRecord;
        }),
        replace(Student, "findOne", (filter) => {
            events.push("studentLookup");
            assert.equal(String(filter.linkedUser), String(targetId));
            return query(linkedStudent);
        }),
        replace(UserRole, "updateMany", async (filter, update, options) => {
            events.push("roleRevoke");
            assert.equal(String(filter.user), String(targetId));
            assert.equal(filter.status, "assigned");
            assert.equal(options.session, session);
            return { matchedCount: 1, modifiedCount: 1 };
        }),
        replace(UserRole, "find", (filter) => {
            if (filter.user) {
                events.push("targetAssignments");
                return query(targetAssignments);
            }
            events.push("remainingAssignments");
            return query(remainingAssignments);
        }),
        replace(Role, "findOne", () => {
            events.push("roleLookup");
            return query(adminRole);
        }),
        replace(Role, "updateOne", async (_filter, _update, options) => {
            events.push("roleLock");
            assert.equal(options.session, session);
            if (roleLockError) throw roleLockError;
            return { matchedCount: 1 };
        }),
        replace(User, "countDocuments", () => {
            events.push("count");
            return { session: async () => activeAdminCount };
        }),
        replace(AuditLog, "create", async (documents, options) => {
            events.push("audit");
            assert.equal(options.session, session);
            if (auditError) throw auditError;
            return documents;
        })
    ];

    const req = { params: { id: String(targetId) }, user: { _id: actorId } };
    const res = response();
    return { events, req, res, restore: () => restores.reverse().forEach((undo) => undo()) };
};

test("self-deletion is rejected before any transaction, mutation, or audit write", async () => {
    const actorId = new mongoose.Types.ObjectId();
    const harness = makeHarness({ actorId, targetId: actorId });
    try {
        await deleteUser(harness.req, harness.res, () => {});
        assert.equal(harness.res.statusCode, 403);
        assert.deepEqual(harness.res.body, { message: "You cannot delete your own account" });
        assert.deepEqual(harness.events, []);
    } finally {
        harness.restore();
    }
});

test("a non-admin deletion succeeds without consulting the legacy role label", async () => {
    const targetId = new mongoose.Types.ObjectId();
    const harness = makeHarness({
        targetId,
        deletedUser: { _id: targetId, role: "admin", disabledAt: undefined },
        targetAssignments: []
    });
    try {
        await deleteUser(harness.req, harness.res, () => {});
        assert.equal(harness.res.statusCode, 200);
        assert.deepEqual(harness.res.body, { message: "User deleted successfully" });
        assert.equal(harness.req.auditRecorded, true);
        assert.ok(!harness.events.includes("roleLookup"));
        assert.ok(harness.events.includes("audit"));
        assert.ok(harness.events.includes("commit"));
    } finally {
        harness.restore();
    }
});

test("deleting the last active system administrator is rejected and rolled back", async () => {
    const targetId = new mongoose.Types.ObjectId();
    const adminRole = { _id: new mongoose.Types.ObjectId(), key: "system_admin", active: true };
    const harness = makeHarness({
        targetId,
        deletedUser: { _id: targetId, disabledAt: undefined },
        targetAssignments: [{ user: targetId, role: adminRole._id }],
        adminRole,
        remainingAssignments: [{ user: targetId }],
        activeAdminCount: 1
    });
    try {
        await deleteUser(harness.req, harness.res, () => {});
        assert.equal(harness.res.statusCode, 409);
        assert.deepEqual(harness.res.body, {
            message: "Cannot delete the last active system administrator"
        });
        assert.equal(harness.req.auditRecorded, undefined);
        assert.ok(!harness.events.includes("delete"));
        assert.ok(harness.events.includes("abort"));
        assert.ok(!harness.events.includes("audit"));
        assert.ok(!harness.events.includes("commit"));
    } finally {
        harness.restore();
    }
});


test("deleting one administrator succeeds when another active administrator remains", async () => {
    const targetId = new mongoose.Types.ObjectId();
    const adminRole = { _id: new mongoose.Types.ObjectId(), key: "system_admin", active: true };
    const harness = makeHarness({
        targetId,
        deletedUser: { _id: targetId, disabledAt: undefined },
        targetAssignments: [{ user: targetId, role: adminRole._id }],
        adminRole,
        remainingAssignments: [
            { user: targetId },
            { user: new mongoose.Types.ObjectId() }
        ],
        activeAdminCount: 2
    });
    try {
        await deleteUser(harness.req, harness.res, () => {});
        assert.equal(harness.res.statusCode, 200);
        assert.equal(harness.req.auditRecorded, true);
        assert.ok(harness.events.includes("roleLock"));
        assert.ok(harness.events.includes("audit"));
        assert.ok(harness.events.includes("commit"));
    } finally {
        harness.restore();
    }
});

test("a role-lock write conflict returns a retryable conflict without audit success", async () => {
    const targetId = new mongoose.Types.ObjectId();
    const adminRole = { _id: new mongoose.Types.ObjectId(), key: "system_admin", active: true };
    const conflict = Object.assign(new Error("write conflict"), { code: 112 });
    const harness = makeHarness({
        targetId,
        deletedUser: { _id: targetId, disabledAt: undefined },
        targetAssignments: [{ user: targetId, role: adminRole._id }],
        adminRole,
        roleLockError: conflict
    });
    try {
        await deleteUser(harness.req, harness.res, () => {});
        assert.equal(harness.res.statusCode, 409);
        assert.deepEqual(harness.res.body, {
            message: "The administrator state changed. Retry the request."
        });
        assert.equal(harness.req.auditRecorded, undefined);
        assert.ok(!harness.events.includes("audit"));
        assert.ok(harness.events.includes("abort"));
    } finally {
        harness.restore();
    }
});

test("audit failure prevents a successful deletion response", async () => {
    const targetId = new mongoose.Types.ObjectId();
    const harness = makeHarness({
        targetId,
        deletedUser: { _id: targetId, disabledAt: undefined },
        targetAssignments: [],
        auditError: new Error("audit storage unavailable")
    });
    try {
        await deleteUser(harness.req, harness.res, () => {});
        assert.notEqual(harness.res.statusCode, 200);
        assert.equal(harness.req.auditRecorded, undefined);
        assert.ok(harness.events.includes("abort"));
        assert.ok(!harness.events.includes("commit"));
    } finally {
        harness.restore();
    }
});

test("deletion is rejected with 409 when a Student references the user via linkedUser", async () => {
    const targetId = new mongoose.Types.ObjectId();
    const linkedStudent = { _id: new mongoose.Types.ObjectId(), linkedUser: targetId };
    const harness = makeHarness({ targetId, linkedStudent });
    try {
        await deleteUser(harness.req, harness.res, () => {});
        assert.equal(harness.res.statusCode, 409);
        assert.deepEqual(harness.res.body, {
            message: "Cannot delete user with an active linked student profile; unlink or resolve the student record first"
        });
        assert.ok(harness.events.includes("studentLookup"));
        assert.ok(!harness.events.includes("delete"));
        assert.ok(harness.events.includes("abort"));
    } finally {
        harness.restore();
    }
});

test("deletion is rejected with 409 when active non-admin UserRole assignments exist", async () => {
    const targetId = new mongoose.Types.ObjectId();
    const lecturerRole = { _id: new mongoose.Types.ObjectId(), key: "lecturer", active: true };
    const harness = makeHarness({
        targetId,
        targetAssignments: [{ user: targetId, role: lecturerRole._id }],
        adminRole: null
    });
    try {
        await deleteUser(harness.req, harness.res, () => {});
        assert.equal(harness.res.statusCode, 409);
        assert.deepEqual(harness.res.body, {
            message: "Cannot delete user with active role assignments; revoke all assigned roles first"
        });
        assert.ok(!harness.events.includes("delete"));
        assert.ok(harness.events.includes("abort"));
    } finally {
        harness.restore();
    }
});

test("user with revoked role history and no active assignments can be deleted, preserving role history", async () => {
    const targetId = new mongoose.Types.ObjectId();
    let deleteManyCalled = false;
    const restoreDeleteMany = replace(UserRole, "deleteMany", async () => {
        deleteManyCalled = true;
        return { deletedCount: 0 };
    });
    const harness = makeHarness({
        targetId,
        targetAssignments: [] // no active assignments
    });
    try {
        await deleteUser(harness.req, harness.res, () => {});
        assert.equal(harness.res.statusCode, 200);
        assert.deepEqual(harness.res.body, { message: "User deleted successfully" });
        assert.equal(deleteManyCalled, false, "UserRole.deleteMany must never be called; history is preserved");
        assert.ok(harness.events.includes("delete"));
        assert.ok(harness.events.includes("commit"));
    } finally {
        restoreDeleteMany();
        harness.restore();
    }
});

test("deleting one administrator soft-revokes active role assignment and preserves history without deleteMany", async () => {
    const targetId = new mongoose.Types.ObjectId();
    const adminRole = { _id: new mongoose.Types.ObjectId(), key: "system_admin", active: true };
    let deleteManyCalled = false;
    const restoreDeleteMany = replace(UserRole, "deleteMany", async () => {
        deleteManyCalled = true;
        return { deletedCount: 0 };
    });
    const harness = makeHarness({
        targetId,
        deletedUser: { _id: targetId, disabledAt: undefined },
        targetAssignments: [{ user: targetId, role: adminRole._id }],
        adminRole,
        remainingAssignments: [
            { user: targetId },
            { user: new mongoose.Types.ObjectId() }
        ],
        activeAdminCount: 2
    });
    try {
        await deleteUser(harness.req, harness.res, () => {});
        assert.equal(harness.res.statusCode, 200);
        assert.ok(harness.events.includes("roleRevoke"), "Active assignment must be soft-revoked");
        assert.equal(deleteManyCalled, false, "UserRole.deleteMany must never be called");
        assert.ok(harness.events.includes("delete"));
        assert.ok(harness.events.includes("commit"));
    } finally {
        restoreDeleteMany();
        harness.restore();
    }
});

test("deletion checks use the transaction session for student lookup and role revocation", async () => {
    const targetId = new mongoose.Types.ObjectId();
    const adminRole = { _id: new mongoose.Types.ObjectId(), key: "system_admin", active: true };
    const harness = makeHarness({
        targetId,
        deletedUser: { _id: targetId, disabledAt: undefined },
        targetAssignments: [{ user: targetId, role: adminRole._id }],
        adminRole,
        remainingAssignments: [
            { user: targetId },
            { user: new mongoose.Types.ObjectId() }
        ],
        activeAdminCount: 2
    });
    try {
        await deleteUser(harness.req, harness.res, () => {});
        assert.equal(harness.res.statusCode, 200);
        assert.ok(harness.events.includes("studentLookup"));
        assert.ok(harness.events.includes("roleRevoke"));
    } finally {
        harness.restore();
    }
});
test("user deletion acquires reference lock before student and role checks", async () => {
    const targetId = new mongoose.Types.ObjectId();
    const harness = makeHarness({
        targetId,
        deletedUser: { _id: targetId, role: "user", disabledAt: undefined }
    });
    try {
        await deleteUser(harness.req, harness.res, () => {});
        assert.equal(harness.res.statusCode, 200);
        const lockIndex = harness.events.indexOf("lock");
        const targetLookupIndex = harness.events.indexOf("targetLookup");
        const studentLookupIndex = harness.events.indexOf("studentLookup");
        const deleteIndex = harness.events.indexOf("delete");
        assert.ok(lockIndex !== -1, "lock must be acquired");
        assert.ok(lockIndex < targetLookupIndex, "lock must precede target lookup");
        assert.ok(lockIndex < studentLookupIndex, "lock must precede student check");
        assert.ok(lockIndex < deleteIndex, "lock must precede deletion");
    } finally {
        harness.restore();
    }
});

test("user deletion fails with 404 when acquireReferenceLock returns false", async () => {
    const targetId = new mongoose.Types.ObjectId();
    const harness = makeHarness({
        targetId,
        lockSucceeds: false
    });
    try {
        await deleteUser(harness.req, harness.res, () => {});
        assert.equal(harness.res.statusCode, 404);
        assert.deepEqual(harness.res.body, { message: "User not found" });
        assert.ok(harness.events.includes("lock"));
        assert.ok(!harness.events.includes("studentLookup"), "student check must not run if lock fails");
        assert.ok(!harness.events.includes("delete"), "delete must not run if lock fails");
        assert.ok(harness.events.includes("abort"));
    } finally {
        harness.restore();
    }
});

test("user deletion guard tests remain database-free", () => {
    assert.equal(mongoose.connection.readyState, 0);
});
