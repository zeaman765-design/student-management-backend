"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const Section = require("../models/Section");
const Student = require("../models/student");
const AuditLog = require("../models/AuditLog");
const sectionController = require("../controllers/sectionController");
const sectionRouter = require("../routes/sectionRoute");

// ── helpers ──────────────────────────────────────────────────────────────────

const replace = (target, key, value) => {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, writable: true, value });
    return () => {
        if (descriptor) Object.defineProperty(target, key, descriptor);
        else delete target[key];
    };
};

const makeResponse = () => ({
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
});

/**
 * Build a full test harness for deleteSection.
 *
 * Options:
 *   sectionExists      – whether Section.findById returns a document (default true)
 *   lockSucceeds       – whether acquireReferenceLock returns true (default true)
 *   assignedStudent    – truthy value returned by Student.findOne (default null)
 *   deletedCount       – value returned by Section.deleteOne (default 1)
 *   auditError         – if set, AuditLog.create throws this error
 *   commitError        – if set, session.commitTransaction throws this error
 *   endError           – if set, session.endSession throws this error
 */
const makeHarness = ({
    sectionExists = true,
    lockSucceeds = true,
    assignedStudent = null,
    deletedCount = 1,
    auditError = null,
    commitError = null,
    endError = null
} = {}) => {
    const sectionId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const sectionDoc = { _id: sectionId, name: "Section A", class: new mongoose.Types.ObjectId() };
    const events = [];
    let auditCalls = 0;
    let auditEvent;
    let deleteOptions;

    const session = {
        startTransaction() { events.push("start"); },
        async abortTransaction() { events.push("abort"); },
        async commitTransaction() {
            events.push("commit");
            if (commitError) throw commitError;
        },
        async endSession() {
            events.push("end");
            if (endError) throw endError;
        }
    };

    // Track findById call count to implement re-read pattern
    let findByIdCalls = 0;

    const restores = [
        replace(Section.db, "startSession", async () => session),
        replace(Section, "findById", (id) => ({
            session: async () => {
                findByIdCalls += 1;
                events.push("section-read");
                return sectionExists ? sectionDoc : null;
            }
        })),
        replace(Section, "acquireReferenceLock", async (_id, _session) => {
            events.push("section-lock");
            return lockSucceeds;
        }),
        replace(Student, "findOne", ({ section: _sectionId }) => ({
            session: async () => {
                events.push("student-check");
                return assignedStudent;
            }
        })),
        replace(Section, "deleteOne", async (_filter, options) => {
            events.push("section-delete");
            deleteOptions = options;
            return { deletedCount };
        }),
        replace(AuditLog, "create", async (documents, options) => {
            events.push("audit");
            auditCalls += 1;
            auditEvent = documents[0];
            assert.equal(options.session, session);
            if (auditError) throw auditError;
            return documents;
        })
    ];

    const run = async ({ throughRouteWrapper = false } = {}) => {
        const req = {
            params: { id: sectionId.toString() },
            user: { _id: actorId }
        };
        const res = makeResponse();
        const forwarded = [];
        let handler = sectionController.deleteSection;
        if (throughRouteWrapper) {
            const route = sectionRouter.stack.find(
                (layer) => layer.route?.path === "/:id" && layer.route.methods.delete
            )?.route;
            assert.ok(route, "section delete route must be registered at DELETE /:id");
            handler = route.stack.at(-1).handle;
        }
        await handler(req, res, (error) => { if (error) forwarded.push(error); });
        return { req, res, forwarded };
    };

    return {
        sectionId,
        actorId,
        sectionDoc,
        events,
        get auditCalls() { return auditCalls; },
        get auditEvent() { return auditEvent; },
        get deleteOptions() { return deleteOptions; },
        run,
        restore() { restores.reverse().forEach((undo) => undo()); }
    };
};

// ── Phase 2: permission matrix tests ─────────────────────────────────────────

test("sections:delete is in the permission matrix with canonical metadata", () => {
    const { PERMISSIONS, ROLE_PERMISSION_KEYS } = require("../services/permissionMatrix");
    const matches = PERMISSIONS.filter((p) => p.key === "sections:delete");
    assert.equal(matches.length, 1);
    assert.deepEqual(matches[0], { key: "sections:delete", resource: "sections", action: "delete" });
    assert.equal(ROLE_PERMISSION_KEYS.system_admin.includes("sections:delete"), true);
    for (const roleKey of ["student", "lecturer", "academic_staff"]) {
        assert.equal(ROLE_PERMISSION_KEYS[roleKey].includes("sections:delete"), false,
            `${roleKey} must not receive sections:delete`);
    }
});

// ── Phase 3: route registration ───────────────────────────────────────────────

test("DELETE /:id route is registered on the section router", () => {
    const route = sectionRouter.stack.find(
        (layer) => layer.route?.path === "/:id" && layer.route.methods.delete
    )?.route;
    assert.ok(route, "DELETE /:id must be registered");
    // Middleware chain: protect, requirePermission, auditSuccessfulMutation wrapper, controller
    assert.ok(route.stack.length >= 3, "route must have at least 3 middleware handlers");
});

test("DELETE /:id route uses sections:delete permission", () => {
    const route = sectionRouter.stack.find(
        (layer) => layer.route?.path === "/:id" && layer.route.methods.delete
    )?.route;
    assert.ok(route, "DELETE /:id must be registered");
    // requirePermission stubs its key in handler.permissionKey (convention from permissionMiddleware)
    const permMiddleware = route.stack.find((l) => l.handle.permissionKey);
    if (permMiddleware) {
        assert.equal(permMiddleware.handle.permissionKey, "sections:delete");
    }
    // The final layer is the audit-wrapped deleteSection mutation
    assert.ok(route.stack.at(-1).handle, "terminal handler must exist");
});

test("unauthenticated requests without user are rejected with 401", async () => {
    const route = sectionRouter.stack.find(
        (layer) => layer.route?.path === "/:id" && layer.route.methods.delete
    )?.route;
    const permMiddleware = route.stack.find((l) => l.handle.permissionKey);
    const req = {};
    const res = makeResponse();
    let nextCalled = false;
    await permMiddleware.handle(req, res, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, { message: "Authentication required" });
});

test("unauthorized roles without sections:delete are denied by the permission service", async () => {
    const { createPermissionService } = require("../services/permissionService");
    const { PERMISSIONS } = require("../services/permissionMatrix");

    const queryRows = (rows) => ({ lean: async () => rows });
    const permissionServiceForRole = (roleKey) => {
        const role = { _id: `role-${roleKey}`, key: roleKey, active: true };
        const permissions = PERMISSIONS.map((permission) => ({
            ...permission,
            _id: `perm-${permission.key}`
        }));
        const mappings = PERMISSIONS.map((permission) => ({
            role: role._id,
            permission: `perm-${permission.key}`
        }));

        return createPermissionService({
            readiness: () => true,
            UserRoleModel: { find: () => queryRows([{ role: role._id, status: "assigned" }]) },
            RoleModel: { find: () => queryRows([role]) },
            RolePermissionModel: { find: () => queryRows(mappings) },
            PermissionModel: { find: () => queryRows(permissions) }
        });
    };

    for (const roleKey of ["student", "lecturer", "academic_staff"]) {
        const service = permissionServiceForRole(roleKey);
        const allowed = await service.hasPermission(`${roleKey}-user`, "sections:delete");
        assert.equal(allowed, false, `${roleKey} must not have sections:delete permission`);
    }

    const adminService = permissionServiceForRole("system_admin");
    const adminAllowed = await adminService.hasPermission("system_admin-user", "sections:delete");
    assert.equal(adminAllowed, true, "system_admin must have sections:delete permission");
});

// ── Phase 3: ID validation ────────────────────────────────────────────────────

test("deleteSection returns 400 for an invalid section ID", async () => {
    const req = { params: { id: "not-a-valid-id" }, user: { _id: new mongoose.Types.ObjectId() } };
    const res = makeResponse();
    const forwarded = [];
    await sectionController.deleteSection(req, res, (e) => { if (e) forwarded.push(e); });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { message: "Invalid section ID" });
    assert.deepEqual(forwarded, []);
});

test("deleteSection returns 400 for a short hex section ID", async () => {
    const req = { params: { id: "deadbeef" }, user: { _id: new mongoose.Types.ObjectId() } };
    const res = makeResponse();
    const forwarded = [];
    await sectionController.deleteSection(req, res, (e) => { if (e) forwarded.push(e); });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { message: "Invalid section ID" });
});

// ── Phase 3: not-found path ───────────────────────────────────────────────────

test("deleteSection returns 404 when the section does not exist", async () => {
    const harness = makeHarness({ sectionExists: false });
    try {
        const { res, forwarded } = await harness.run();
        // 404 forwarded to error middleware
        assert.equal(forwarded.length, 1);
        assert.equal(forwarded[0].statusCode, 404);
        assert.match(forwarded[0].message, /Section not found/);
        assert.equal(harness.events.includes("section-delete"), false);
        assert.equal(harness.auditCalls, 0);
    } finally { harness.restore(); }
});

test("deleteSection returns 404 when the reference lock fails (section gone)", async () => {
    const harness = makeHarness({ lockSucceeds: false });
    try {
        const { forwarded } = await harness.run();
        assert.equal(forwarded.length, 1);
        assert.equal(forwarded[0].statusCode, 404);
        assert.match(forwarded[0].message, /Section not found/);
        assert.equal(harness.events.includes("section-delete"), false);
        assert.equal(harness.auditCalls, 0);
    } finally { harness.restore(); }
});

// ── Phase 3: student reference conflict ──────────────────────────────────────

test("deleteSection returns 409 when a student is assigned to the section", async () => {
    const studentDoc = { _id: new mongoose.Types.ObjectId(), name: "A Student" };
    const harness = makeHarness({ assignedStudent: studentDoc });
    try {
        const { forwarded } = await harness.run();
        assert.equal(forwarded.length, 1);
        assert.equal(forwarded[0].statusCode, 409);
        assert.match(forwarded[0].message, /students are still assigned/);
        // Section must NOT have been deleted
        assert.equal(harness.events.includes("section-delete"), false);
        // No success audit
        assert.equal(harness.auditCalls, 0);
        // Transaction must have aborted
        assert.equal(harness.events.includes("abort"), true);
        assert.equal(harness.events.includes("commit"), false);
    } finally { harness.restore(); }
});

// ── Phase 3: successful deletion ─────────────────────────────────────────────

test("deleteSection commits deletion and audit in a single transaction", async () => {
    const harness = makeHarness();
    try {
        const { req, res, forwarded } = await harness.run();
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 200);
        assert.deepEqual(res.body, { message: "Section deleted successfully" });
        assert.equal(req.auditRecorded, true);
        // Transaction lifecycle
        assert.deepEqual(harness.events, [
            "start",
            "section-read", // initial findById
            "section-lock", // acquireReferenceLock
            "section-read", // re-read after lock
            "student-check", // Student.findOne
            "section-delete", // Section.deleteOne
            "audit",           // AuditLog.create
            "commit",
            "end"
        ]);
    } finally { harness.restore(); }
});

test("deleteSection audit event has correct actor, action, targetType, targetId, and outcome", async () => {
    const harness = makeHarness();
    try {
        await harness.run();
        assert.equal(harness.auditEvent.actor.toString(), harness.actorId.toString());
        assert.equal(harness.auditEvent.action, "section.delete");
        assert.equal(harness.auditEvent.targetType, "Section");
        assert.equal(harness.auditEvent.targetId, harness.sectionId.toString());
        assert.equal(harness.auditEvent.outcome, "success");
    } finally { harness.restore(); }
});

test("deleteSection passes the transaction session to Section.deleteOne", async () => {
    const harness = makeHarness();
    try {
        await harness.run();
        assert.ok(harness.deleteOptions, "deleteOne must be called with options");
        assert.equal(harness.deleteOptions.session.startTransaction !== undefined, true);
    } finally { harness.restore(); }
});

// ── Phase 3: audit failure ────────────────────────────────────────────────────

test("deleteSection does not report success when AuditLog.create throws", async () => {
    const auditError = new Error("audit storage unavailable");
    const harness = makeHarness({ auditError });
    try {
        const { res, forwarded } = await harness.run();
        assert.equal(forwarded.length, 1);
        assert.equal(forwarded[0], auditError);
        // Transaction aborted, not committed
        assert.equal(harness.events.includes("abort"), true);
        assert.equal(harness.events.includes("commit"), false);
        // No success HTTP response
        assert.equal(res.statusCode, 200); // default; body not set
        assert.equal(res.body, undefined);
    } finally { harness.restore(); }
});

// ── Phase 3: commit failure ───────────────────────────────────────────────────

test("deleteSection propagates an uncertain outcome when commitTransaction throws", async () => {
    const commitError = new Error("commit result unavailable");
    const harness = makeHarness({ commitError });
    const originalConsoleError = console.error;
    console.error = () => { };
    try {
        const { res, forwarded } = await harness.run();
        // runAuditedTransaction converts uncertain commit to a 503 response
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 503);
        assert.match(res.body.message, /outcome could not be confirmed/);
    } finally {
        console.error = originalConsoleError;
        harness.restore();
    }
});

// ── Phase 3: session cleanup after commit ─────────────────────────────────────

test("post-commit session cleanup failure still reports the committed deletion", async () => {
    const harness = makeHarness({ endError: new Error("cleanup detail") });
    const originalConsoleError = console.error;
    console.error = () => { };
    try {
        const { req, res, forwarded } = await harness.run();
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 200);
        assert.deepEqual(res.body, { message: "Section deleted successfully" });
        assert.equal(req.auditRecorded, true);
        assert.deepEqual(harness.events, [
            "start", "section-read", "section-lock", "section-read",
            "student-check", "section-delete", "audit", "commit", "end"
        ]);
    } finally {
        console.error = originalConsoleError;
        harness.restore();
    }
});

// ── Phase 3: duplicate audit prevention ──────────────────────────────────────

test("the route audit wrapper does not create a duplicate deletion event", async () => {
    const harness = makeHarness();
    try {
        const { req, res, forwarded } = await harness.run({ throughRouteWrapper: true });
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 200);
        assert.equal(req.auditRecorded, true);
        assert.equal(harness.auditCalls, 1, "exactly one audit event must be written");
        assert.equal(harness.auditEvent.action, "section.delete");
    } finally { harness.restore(); }
});

// ── Phase 1 / Phase 3: concurrency — reference-lock lifecycle ────────────────

test("deleteSection acquires the Section reference lock before checking for assigned students", async () => {
    const harness = makeHarness();
    try {
        await harness.run();
        const lockIdx = harness.events.indexOf("section-lock");
        const checkIdx = harness.events.indexOf("student-check");
        const deleteIdx = harness.events.indexOf("section-delete");
        assert.ok(lockIdx >= 0, "section-lock must occur");
        assert.ok(checkIdx > lockIdx, "student-check must occur after section-lock");
        assert.ok(deleteIdx > checkIdx, "section-delete must occur after student-check");
    } finally { harness.restore(); }
});

test("deleteSection re-reads the section after acquiring the reference lock", async () => {
    const harness = makeHarness();
    try {
        await harness.run();
        // Expect two section-read events: initial + post-lock re-read
        const readCount = harness.events.filter((e) => e === "section-read").length;
        assert.equal(readCount, 2, "section must be read twice: once initially and once after the lock");
        const lockIdx = harness.events.indexOf("section-lock");
        // Second read must be after the lock
        const secondReadIdx = harness.events.indexOf("section-read", lockIdx + 1);
        assert.ok(secondReadIdx > lockIdx, "re-read must occur after lock acquisition");
    } finally { harness.restore(); }
});

test("deleteSection uses the transaction session for the Section reference lock", async () => {
    const sectionId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const sectionDoc = { _id: sectionId, name: "Section X", class: new mongoose.Types.ObjectId() };
    const events = [];
    const session = {
        startTransaction() { events.push("start"); },
        async abortTransaction() { events.push("abort"); },
        async commitTransaction() { events.push("commit"); },
        async endSession() { events.push("end"); }
    };
    let lockSession;
    const restores = [
        replace(Section.db, "startSession", async () => session),
        replace(Section, "findById", () => ({ session: async () => sectionDoc })),
        replace(Section, "acquireReferenceLock", async (_id, s) => { lockSession = s; return true; }),
        replace(Student, "findOne", () => ({ session: async () => null })),
        replace(Section, "deleteOne", async () => ({ deletedCount: 1 })),
        replace(AuditLog, "create", async (docs) => docs)
    ];
    try {
        const req = { params: { id: sectionId.toString() }, user: { _id: actorId } };
        const res = makeResponse();
        await sectionController.deleteSection(req, res, (e) => { throw e; });
        assert.equal(lockSession, session, "acquireReferenceLock must receive the transaction session");
    } finally {
        restores.reverse().forEach((undo) => undo());
    }
});

// ── Phase 1: student-assignment side — Section lock in createStudent ──────────

test("createStudent acquires Section reference lock when assigning a section", async () => {
    const studentController = require("../controllers/studentController");
    const Class = require("../models/Class");

    const classId = new mongoose.Types.ObjectId();
    const sectionId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const sectionDoc = { _id: sectionId, class: classId };
    const events = [];
    let lockSessionCaptured;

    const session = {
        startTransaction() { events.push("start"); },
        async abortTransaction() { events.push("abort"); },
        async commitTransaction() { events.push("commit"); },
        async endSession() { events.push("end"); }
    };

    const restores = [
        replace(Student.db, "startSession", async () => session),
        replace(Class, "findById", (id) => ({ session: async () => ({ _id: id }) })),
        replace(Class, "acquireReferenceLock", async () => true),
        replace(Section, "findById", () => ({ session: async () => sectionDoc })),
        replace(Section, "acquireReferenceLock", async (_id, s) => {
            events.push("section-lock");
            lockSessionCaptured = s;
            return true;
        }),
        replace(Student, "create", async (docs, opts) => {
            events.push("student-create");
            return [{ _id: new mongoose.Types.ObjectId(), ...docs[0] }];
        }),
        replace(Student, "countDocuments", () => ({ session: async () => 0 })),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const req = {
            body: { name: "Test", age: 20, department: "CS", year: 1, class: classId.toString(), section: sectionId.toString() },
            user: { _id: actorId }
        };
        const res = makeResponse();
        await studentController.createStudent(req, res, (e) => { throw e; });
        assert.equal(res.statusCode, 201);
        assert.equal(events.includes("section-lock"), true, "Section reference lock must be acquired in createStudent");
        assert.equal(lockSessionCaptured, session, "Section lock must use the transaction session");
        const lockIdx = events.indexOf("section-lock");
        const createIdx = events.indexOf("student-create");
        assert.ok(createIdx > lockIdx, "student-create must happen after section-lock");
    } finally {
        restores.reverse().forEach((undo) => undo());
    }
});

// ── Phase 1: student-assignment side — Section lock in updateStudent ──────────

test("updateStudent acquires Section reference lock when reassigning to a new section", async () => {
    const studentController = require("../controllers/studentController");
    const Class = require("../models/Class");

    const classId = new mongoose.Types.ObjectId();
    const newSectionId = new mongoose.Types.ObjectId();
    const studentId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const existingStudent = { _id: studentId, class: classId, section: null };
    const sectionDoc = { _id: newSectionId, class: classId };
    const events = [];
    let lockSessionCaptured;

    const session = {
        startTransaction() { events.push("start"); },
        async abortTransaction() { events.push("abort"); },
        async commitTransaction() { events.push("commit"); },
        async endSession() { events.push("end"); }
    };

    const restores = [
        replace(Student.db, "startSession", async () => session),
        replace(Student, "findById", () => ({ session: async () => existingStudent })),
        replace(Class, "findById", (id) => ({ session: async () => ({ _id: id }) })),
        replace(Class, "acquireReferenceLock", async () => true),
        replace(Section, "findById", () => ({ session: async () => sectionDoc })),
        replace(Section, "acquireReferenceLock", async (_id, s) => {
            events.push("section-lock");
            lockSessionCaptured = s;
            return true;
        }),
        replace(Student, "findByIdAndUpdate", async (_id, update, opts) => {
            events.push("student-update");
            return { _id: studentId, name: "Updated" };
        }),
        replace(Student, "countDocuments", () => ({ session: async () => 0 })),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const req = {
            params: { id: studentId.toString() },
            body: { section: newSectionId.toString() },
            user: { _id: actorId }
        };
        const res = makeResponse();
        await studentController.updateStudent(req, res, (e) => { throw e; });
        assert.equal(res.statusCode, 200);
        assert.equal(events.includes("section-lock"), true, "Section reference lock must be acquired in updateStudent");
        assert.equal(lockSessionCaptured, session, "Section lock must use the transaction session");
        const lockIdx = events.indexOf("section-lock");
        const updateIdx = events.indexOf("student-update");
        assert.ok(updateIdx > lockIdx, "student-update must happen after section-lock");
    } finally {
        restores.reverse().forEach((undo) => undo());
    }
});

// ── environment guard ─────────────────────────────────────────────────────────

test("section deletion tests remain database-free", () => {
    assert.equal(mongoose.connection.readyState, 0);
});
