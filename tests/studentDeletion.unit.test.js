const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const Student = require("../models/student");
const Section = require("../models/Section");
const StudentVerification = require("../models/StudentVerification");
const AuditLog = require("../models/AuditLog");
const studentController = require("../controllers/studentController");
const studentRouter = require("../routes/studentRoute");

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

const makeHarness = ({
    auditError,
    commitError,
    endError,
    missingStudent = false,
    studentData = {},
    sectionRecord,
    sectionLockOutcome = true
} = {}) => {
    const events = [];
    const studentId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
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
    const record = { _id: studentId, name: "Private student record", ...studentData };
    let auditCalls = 0;
    let auditEvent;
    let deleteOptions;
    let verificationDeleteOptions;
    let verificationDeleteFilter;
    let sectionLockCalls = [];

    const restore = [
        replace(Student.db, "startSession", async () => session),
        replace(Student, "findById", (id) => ({
            session: async (sess) => {
                assert.equal(sess, session);
                assert.equal(String(id), studentId.toString());
                return missingStudent ? null : record;
            }
        })),
        replace(Student, "findByIdAndDelete", async (id, options) => {
            events.push("delete");
            assert.equal(String(id), studentId.toString());
            deleteOptions = options;
            assert.equal(options.session, session);
            return missingStudent ? null : record;
        }),
        replace(Section, "findById", (id) => ({
            session: async (sess) => {
                assert.equal(sess, session);
                if (sectionRecord !== undefined) return sectionRecord;
                return { _id: id };
            }
        })),
        replace(Section, "acquireReferenceLock", async (id, sess) => {
            events.push("sectionLock");
            assert.equal(sess, session);
            sectionLockCalls.push(String(id));
            return sectionLockOutcome;
        }),
        replace(StudentVerification, "deleteMany", async (filter, options) => {
            events.push("deleteVerifications");
            assert.equal(options.session, session);
            verificationDeleteOptions = options;
            verificationDeleteFilter = filter;
            return { deletedCount: 1 };
        }),
        replace(AuditLog, "create", async (documents, options) => {
            events.push("audit");
            auditCalls += 1;
            assert.equal(options.session, session);
            auditEvent = documents[0];
            if (auditError) throw auditError;
            return documents;
        })
    ];

    return {
        events,
        session,
        studentId,
        actorId,
        record,
        get auditCalls() { return auditCalls; },
        get auditEvent() { return auditEvent; },
        get deleteOptions() { return deleteOptions; },
        get verificationDeleteOptions() { return verificationDeleteOptions; },
        get verificationDeleteFilter() { return verificationDeleteFilter; },
        get sectionLockCalls() { return sectionLockCalls; },
        restore() { restore.reverse().forEach((undo) => undo()); }
    };
};

const runController = async (harness, { throughRouteWrapper = false, customId } = {}) => {
    const req = {
        params: { id: customId !== undefined ? customId : harness.studentId.toString() },
        user: { _id: harness.actorId }
    };
    const res = makeResponse();
    const forwarded = [];
    let handler = studentController.deleteStudent;
    if (throughRouteWrapper) {
        const route = studentRouter.stack.find((layer) => layer.route?.path === "/:id" && layer.route.methods.delete)?.route;
        assert.ok(route, "student delete route exists");
        handler = route.stack.at(-1).handle;
    }
    await handler(req, res, (error) => { if (error) forwarded.push(error); });
    return { req, res, forwarded };
};

test("Student deletion and approved audit event commit with the same session", async () => {
    const harness = makeHarness();
    try {
        const { req, res, forwarded } = await runController(harness);
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 200);
        assert.deepEqual(res.body, { message: "Student deleted successfully" });
        assert.equal(harness.deleteOptions.session, harness.session);
        assert.deepEqual(harness.events, ["start", "deleteVerifications", "delete", "audit", "commit", "end"]);
        assert.equal(harness.auditEvent.actor.toString(), harness.actorId.toString());
        assert.equal(harness.auditEvent.action, "student.delete");
        assert.equal(harness.auditEvent.targetType, "Student");
        assert.equal(harness.auditEvent.targetId, harness.studentId.toString());
        assert.equal(harness.auditEvent.outcome, "success");
        assert.equal(req.auditRecorded, true);
    } finally { harness.restore(); }
});

test("Student deletion validates student ID format and rejects invalid ID with 400", async () => {
    const harness = makeHarness();
    try {
        const { res, forwarded } = await runController(harness, { customId: "not-a-valid-24-hex-id" });
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 400);
        assert.deepEqual(res.body, { message: "Invalid student ID" });
        assert.equal(harness.events.length, 0);
    } finally { harness.restore(); }
});

test("Student deletion returns 404 when student does not exist", async () => {
    const harness = makeHarness({ missingStudent: true });
    try {
        const { res, forwarded } = await runController(harness);
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 404);
        assert.deepEqual(res.body, { message: "Student not found" });
        assert.equal(harness.events.includes("abort"), true);
        assert.equal(harness.events.includes("commit"), false);
    } finally { harness.restore(); }
});

test("Student deletion rejects deleting student with linkedUser with 409", async () => {
    const linkedUserId = new mongoose.Types.ObjectId();
    const harness = makeHarness({ studentData: { linkedUser: linkedUserId } });
    try {
        const { res, forwarded } = await runController(harness);
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 409);
        assert.match(res.body.message, /linked user account or verified identity/i);
        assert.equal(harness.events.includes("abort"), true);
        assert.equal(harness.events.includes("delete"), false);
    } finally { harness.restore(); }
});

test("Student deletion rejects deleting student with identityVerifiedAt with 409", async () => {
    const harness = makeHarness({ studentData: { identityVerifiedAt: new Date() } });
    try {
        const { res, forwarded } = await runController(harness);
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 409);
        assert.match(res.body.message, /linked user account or verified identity/i);
        assert.equal(harness.events.includes("abort"), true);
        assert.equal(harness.events.includes("delete"), false);
    } finally { harness.restore(); }
});

test("Student deletion rejects deleting student with identityVerifiedBy with 409", async () => {
    const adminId = new mongoose.Types.ObjectId();
    const harness = makeHarness({ studentData: { identityVerifiedBy: adminId } });
    try {
        const { res, forwarded } = await runController(harness);
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 409);
        assert.match(res.body.message, /linked user account or verified identity/i);
        assert.equal(harness.events.includes("abort"), true);
        assert.equal(harness.events.includes("delete"), false);
    } finally { harness.restore(); }
});

test("Student deletion acquires Section reference lock when student belongs to a section", async () => {
    const sectionId = new mongoose.Types.ObjectId();
    const harness = makeHarness({ studentData: { section: sectionId } });
    try {
        const { res, forwarded } = await runController(harness);
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 200);
        assert.equal(harness.sectionLockCalls.length, 1);
        assert.equal(harness.sectionLockCalls[0], sectionId.toString());
        assert.deepEqual(harness.events, ["start", "sectionLock", "deleteVerifications", "delete", "audit", "commit", "end"]);
    } finally { harness.restore(); }
});

test("Student deletion removes pending StudentVerification challenges with session", async () => {
    const harness = makeHarness();
    try {
        const { res, forwarded } = await runController(harness);
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 200);
        assert.equal(harness.verificationDeleteOptions.session, harness.session);
        assert.equal(harness.verificationDeleteFilter.student.toString(), harness.studentId.toString());
    } finally { harness.restore(); }
});

test("audit failure aborts Student deletion and does not send success", async () => {
    const auditError = new Error("audit persistence failed");
    const harness = makeHarness({ auditError });
    try {
        const { res, forwarded } = await runController(harness);
        assert.equal(forwarded.length, 1);
        assert.equal(forwarded[0], auditError);
        assert.equal(harness.events.includes("abort"), true);
        assert.equal(harness.events.includes("commit"), false);
        assert.equal(res.statusCode, 200);
        assert.equal(res.body, undefined);
    } finally { harness.restore(); }
});

test("uncertain commit returns a generic indeterminate response", async () => {
    const harness = makeHarness({ commitError: new Error("commit result unavailable") });
    const originalError = console.error;
    console.error = () => {};
    try {
        const { res, forwarded } = await runController(harness);
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 503);
        assert.deepEqual(res.body, {
            message: "Student deletion outcome could not be confirmed. Check the record before retrying."
        });
        assert.equal(harness.events.includes("commit"), true);
        assert.equal(harness.events.includes("abort"), false);
    } finally {
        console.error = originalError;
        harness.restore();
    }
});

test("post-commit session cleanup failure still reports the committed deletion", async () => {
    const harness = makeHarness({ endError: new Error("cleanup detail") });
    const originalError = console.error;
    console.error = () => {};
    try {
        const { req, res, forwarded } = await runController(harness);
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 200);
        assert.deepEqual(res.body, { message: "Student deleted successfully" });
        assert.equal(req.auditRecorded, true);
        assert.deepEqual(harness.events, ["start", "deleteVerifications", "delete", "audit", "commit", "end"]);
    } finally {
        console.error = originalError;
        harness.restore();
    }
});

test("the route audit wrapper does not create a duplicate deletion event", async () => {
    const harness = makeHarness();
    try {
        const { req, res, forwarded } = await runController(harness, { throughRouteWrapper: true });
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 200);
        assert.equal(req.auditRecorded, true);
        assert.equal(harness.auditCalls, 1);
        assert.equal(harness.auditEvent.action, "student.delete");
    } finally { harness.restore(); }
});
