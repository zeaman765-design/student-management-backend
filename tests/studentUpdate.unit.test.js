const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const Student = require("../models/student");
const Class = require("../models/Class");
const Section = require("../models/Section");
const AuditLog = require("../models/AuditLog");
const studentController = require("../controllers/studentController");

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

const makeHarness = ({ body, existingStudent, sectionRecord } = {}) => {
    const studentId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const events = [];
    const session = {
        startTransaction() { events.push("start"); },
        async abortTransaction() { events.push("abort"); },
        async commitTransaction() { events.push("commit"); },
        async endSession() { events.push("end"); }
    };
    let capturedUpdate;
    let capturedOptions;
    let auditEvent;
    let sessionStarts = 0;

    const restores = [
        replace(Student.db, "startSession", async () => {
            sessionStarts += 1;
            return session;
        }),
        replace(Student, "findByIdAndUpdate", async (id, update, options) => {
            events.push("update");
            assert.equal(String(id), studentId.toString());
            capturedUpdate = update;
            capturedOptions = options;
            return { _id: studentId, name: "Updated Student" };
        }),
        replace(AuditLog, "create", async (documents, options) => {
            events.push("audit");
            assert.equal(options.session, session);
            auditEvent = documents[0];
            return documents;
        })
    ];

    if (existingStudent !== undefined) {
        restores.push(
            replace(Student, "findById", () => ({ session: async () => existingStudent })),
            replace(Class, "findById", (id) => ({ session: async () => ({ _id: id }) })),
            replace(Class, "acquireReferenceLock", async () => true),
            replace(Section, "findById", () => ({ session: async () => sectionRecord })),
            replace(Section, "acquireReferenceLock", async () => true)
        );
    }

    const run = async () => {
        const req = {
            params: { id: studentId.toString() },
            body,
            user: { _id: actorId }
        };
        const res = makeResponse();
        const forwarded = [];
        await studentController.updateStudent(req, res, (error) => { if (error) forwarded.push(error); });
        return { req, res, forwarded };
    };

    return {
        studentId,
        actorId,
        events,
        run,
        get capturedUpdate() { return capturedUpdate; },
        get capturedOptions() { return capturedOptions; },
        get auditEvent() { return auditEvent; },
        get sessionStarts() { return sessionStarts; },
        restore() { restores.reverse().forEach((undo) => undo()); }
    };
};

test("ordinary student update writes only the allowlisted editable fields", async () => {
    const harness = makeHarness({
        body: {
            name: "Updated Student",
            age: 22,
            department: "Software Engineering",
            year: 3,
            linkedUser: "507f1f77bcf86cd799439011",
            studentNumber: "STU-SECRET-1",
            identityVerifiedAt: "2026-01-01T00:00:00.000Z",
            identityVerifiedBy: "507f1f77bcf86cd799439012",
            __v: 99,
            _id: "507f1f77bcf86cd799439013"
        }
    });

    try {
        const { res, forwarded } = await harness.run();

        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 200);
        assert.deepEqual(harness.capturedUpdate, {
            name: "Updated Student",
            age: 22,
            department: "Software Engineering",
            year: 3
        });
        assert.equal(harness.capturedOptions.new, true);
        assert.equal(harness.capturedOptions.runValidators, true);
        assert.equal(harness.auditEvent.action, "student.update");
        assert.equal(harness.auditEvent.targetId, harness.studentId.toString());
        assert.deepEqual(harness.events, ["start", "update", "audit", "commit", "end"]);
    } finally {
        harness.restore();
    }
});

test("a request containing only protected identity metadata is rejected without side effects", async () => {
    const harness = makeHarness({
        body: {
            linkedUser: "507f1f77bcf86cd799439011",
            studentNumber: "STU-SECRET-2",
            identityVerifiedAt: "2026-01-01T00:00:00.000Z",
            identityVerifiedBy: "507f1f77bcf86cd799439012"
        }
    });

    try {
        const { res, forwarded } = await harness.run();

        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 400);
        assert.deepEqual(res.body, { message: "No supported student fields to update" });
        assert.equal(harness.capturedUpdate, undefined);
        assert.equal(harness.sessionStarts, 0);
        assert.equal(harness.auditEvent, undefined);
        assert.deepEqual(harness.events, []);
    } finally {
        harness.restore();
    }
});

test("a request containing only unknown fields is rejected without side effects", async () => {
    const harness = makeHarness({
        body: {
            _id: "507f1f77bcf86cd799439013",
            __v: 9,
            role: "admin"
        }
    });

    try {
        const { res, forwarded } = await harness.run();

        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 400);
        assert.deepEqual(res.body, { message: "No supported student fields to update" });
        assert.equal(harness.capturedUpdate, undefined);
        assert.equal(harness.sessionStarts, 0);
        assert.equal(harness.auditEvent, undefined);
        assert.deepEqual(harness.events, []);
    } finally {
        harness.restore();
    }
});

test("operator updates cannot write protected identity metadata", async () => {
    const harness = makeHarness({
        body: {
            $set: {
                name: "Updated Student",
                linkedUser: "507f1f77bcf86cd799439011",
                identityVerifiedBy: "507f1f77bcf86cd799439012"
            },
            $unset: {
                age: "",
                studentNumber: "",
                identityVerifiedAt: ""
            }
        }
    });

    try {
        const { res, forwarded } = await harness.run();

        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 200);
        assert.deepEqual(harness.capturedUpdate, {
            $set: { name: "Updated Student" },
            $unset: { age: "" }
        });
    } finally {
        harness.restore();
    }
});

test("class and section remain editable while protected metadata is stripped", async () => {
    const oldClassId = new mongoose.Types.ObjectId();
    const oldSectionId = new mongoose.Types.ObjectId();
    const newClassId = new mongoose.Types.ObjectId();
    const newSectionId = new mongoose.Types.ObjectId();
    const harness = makeHarness({
        body: {
            name: "Moved Student",
            class: newClassId.toString(),
            section: newSectionId.toString(),
            linkedUser: "507f1f77bcf86cd799439011",
            studentNumber: "STU-SECRET-3"
        },
        existingStudent: { _id: "student-1", class: oldClassId, section: oldSectionId },
        sectionRecord: { _id: newSectionId, class: newClassId }
    });

    try {
        const { res, forwarded } = await harness.run();

        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 200);
        assert.deepEqual(harness.capturedUpdate, {
            name: "Moved Student",
            class: newClassId.toString(),
            section: newSectionId.toString()
        });
    } finally {
        harness.restore();
    }
});
