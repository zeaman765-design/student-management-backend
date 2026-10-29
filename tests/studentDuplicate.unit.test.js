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

const makeDuplicateKeyError = ({ keyPattern, keyValue, message } = {}) => {
    const err = new Error(message || "E11000 duplicate key error collection: astu.students index: test_idx dup key: { id: 1 }");
    err.code = 11000;
    err.codeName = "DuplicateKey";
    if (keyPattern) err.keyPattern = keyPattern;
    if (keyValue) err.keyValue = keyValue;
    return err;
};

// =========================================================================
// 1. Helper unit tests: isDuplicateKeyError & getDuplicateStudentErrorMessage
// =========================================================================
test("isDuplicateKeyError identifies MongoDB duplicate-key errors accurately", () => {
    assert.equal(studentController.isDuplicateKeyError({ code: 11000 }), true);
    assert.equal(studentController.isDuplicateKeyError({ codeName: "DuplicateKey" }), true);
    assert.equal(studentController.isDuplicateKeyError(makeDuplicateKeyError()), true);

    // Negative cases
    assert.equal(studentController.isDuplicateKeyError(null), false);
    assert.equal(studentController.isDuplicateKeyError(undefined), false);
    assert.equal(studentController.isDuplicateKeyError({}), false);
    assert.equal(studentController.isDuplicateKeyError({ code: 112 }), false); // WriteConflict
    assert.equal(studentController.isDuplicateKeyError({ name: "ValidationError" }), false);
    assert.equal(studentController.isDuplicateKeyError({ name: "CastError" }), false);
    assert.equal(studentController.isDuplicateKeyError(new Error("Generic error")), false);
});

test("getDuplicateStudentErrorMessage resolves safe messages without exposing internals", () => {
    // studentNumber collision
    const studentNumberErr1 = makeDuplicateKeyError({ keyPattern: { studentNumber: 1 } });
    assert.equal(studentController.getDuplicateStudentErrorMessage(studentNumberErr1), "A student with this student number already exists");

    const studentNumberErr2 = makeDuplicateKeyError({ message: "E11000 duplicate key error ... dup key: { studentNumber: \"STU-001\" }" });
    assert.equal(studentController.getDuplicateStudentErrorMessage(studentNumberErr2), "A student with this student number already exists");

    // linkedUser collision
    const linkedUserErr1 = makeDuplicateKeyError({ keyPattern: { linkedUser: 1 } });
    assert.equal(studentController.getDuplicateStudentErrorMessage(linkedUserErr1), "A student is already linked to this user account");

    const linkedUserErr2 = makeDuplicateKeyError({ message: "E11000 duplicate key error ... index: student_linked_user_unique dup key: { linkedUser: ObjectId(...) }" });
    assert.equal(studentController.getDuplicateStudentErrorMessage(linkedUserErr2), "A student is already linked to this user account");

    // Generic collision
    const genericErr = makeDuplicateKeyError();
    assert.equal(studentController.getDuplicateStudentErrorMessage(genericErr), "A student with this identifier already exists");

    // Must never leak collection names, index names, or raw driver strings
    const safeMsg = studentController.getDuplicateStudentErrorMessage(genericErr);
    assert.match(safeMsg, /^A student /);
    assert.doesNotMatch(safeMsg, /E11000|collection|index|dup key/i);
});

// =========================================================================
// 2. createStudent duplicate-key handling tests
// =========================================================================
const makeCreateHarness = ({
    body,
    createError,
    sectionRecord,
    classRecords = {}
} = {}) => {
    const actorId = new mongoose.Types.ObjectId();
    const events = [];
    const session = {
        startTransaction() { events.push("start"); },
        async abortTransaction() { events.push("abort"); },
        async commitTransaction() { events.push("commit"); },
        async endSession() { events.push("end"); }
    };
    let auditEvent = null;

    const restores = [
        replace(Student.db, "startSession", async () => session),
        replace(Student, "create", async () => {
            events.push("create");
            if (createError) throw createError;
            return [{ _id: new mongoose.Types.ObjectId(), ...body }];
        }),
        replace(Student, "countDocuments", () => ({
            session: async () => 0
        })),
        replace(Class, "findById", (id) => ({
            session: async () => {
                const idStr = String(id);
                if (idStr in classRecords) return classRecords[idStr];
                return { _id: id };
            }
        })),
        replace(Class, "acquireReferenceLock", async () => true),
        replace(Section, "findById", (id) => ({
            session: async () => {
                if (sectionRecord !== undefined) return sectionRecord;
                return { _id: id };
            }
        })),
        replace(Section, "acquireReferenceLock", async () => true),
        replace(AuditLog, "create", async (documents, options) => {
            events.push("audit");
            assert.equal(options.session, session);
            auditEvent = documents[0];
            return documents;
        })
    ];

    const run = async () => {
        const req = {
            body,
            user: { _id: actorId }
        };
        const res = makeResponse();
        const forwarded = [];
        await studentController.createStudent(req, res, (error) => { if (error) forwarded.push(error); });
        return { req, res, forwarded };
    };

    return {
        actorId,
        events,
        getAuditEvent: () => auditEvent,
        run,
        restore() { restores.forEach((r) => r()); }
    };
};

test("createStudent returns 409 Conflict when database throws duplicate key error for class-assigned student", async () => {
    const classId = new mongoose.Types.ObjectId();
    const duplicateError = makeDuplicateKeyError({ keyPattern: { linkedUser: 1 } });
    const harness = makeCreateHarness({
        body: {
            name: "John Doe",
            age: 20,
            department: "Computer Science",
            year: 2,
            class: classId.toString()
        },
        createError: duplicateError
    });

    try {
        const { res } = await harness.run();
        assert.equal(res.statusCode, 409);
        assert.deepEqual(res.body, {
            message: "A student is already linked to this user account"
        });
        assert.deepEqual(harness.events, ["start", "create", "abort", "end"]);
        assert.equal(harness.getAuditEvent(), null);
    } finally {
        harness.restore();
    }
});

test("createStudent returns 409 Conflict when database throws duplicate key error for classless student", async () => {
    const duplicateError = makeDuplicateKeyError({ keyPattern: { studentNumber: 1 } });
    const harness = makeCreateHarness({
        body: {
            name: "Jane Smith",
            age: 21,
            department: "Electrical Engineering",
            year: 3
        },
        createError: duplicateError
    });

    try {
        const { res } = await harness.run();
        assert.equal(res.statusCode, 409);
        assert.deepEqual(res.body, {
            message: "A student with this student number already exists"
        });
        assert.deepEqual(harness.events, ["start", "create", "abort", "end"]);
        assert.equal(harness.getAuditEvent(), null);
    } finally {
        harness.restore();
    }
});

test("createStudent returns generic 409 message for unspecified duplicate identifier", async () => {
    const duplicateError = makeDuplicateKeyError(); // generic duplicate
    const harness = makeCreateHarness({
        body: {
            name: "Alex Brown",
            age: 19,
            department: "Civil Engineering",
            year: 1
        },
        createError: duplicateError
    });

    try {
        const { res } = await harness.run();
        assert.equal(res.statusCode, 409);
        assert.deepEqual(res.body, {
            message: "A student with this identifier already exists"
        });
        assert.doesNotMatch(res.body.message, /E11000|collection|index/);
    } finally {
        harness.restore();
    }
});

// =========================================================================
// 3. updateStudent duplicate-key handling tests
// =========================================================================
const makeUpdateHarness = ({
    studentIdInput,
    body,
    existingStudent,
    updateError
} = {}) => {
    const studentId = studentIdInput !== undefined
        ? (mongoose.isValidObjectId(studentIdInput) ? new mongoose.Types.ObjectId(studentIdInput) : studentIdInput)
        : new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const events = [];
    const session = {
        startTransaction() { events.push("start"); },
        async abortTransaction() { events.push("abort"); },
        async commitTransaction() { events.push("commit"); },
        async endSession() { events.push("end"); }
    };
    let auditEvent = null;

    const restores = [
        replace(Student.db, "startSession", async () => session),
        replace(Student, "findById", () => ({
            session: async () => existingStudent
        })),
        replace(Student, "countDocuments", () => ({
            session: async () => 0
        })),
        replace(Student, "findByIdAndUpdate", async () => {
            events.push("update");
            if (updateError) throw updateError;
            return { _id: studentId, ...existingStudent, ...body };
        }),
        replace(Class, "findById", (id) => ({
            session: async () => ({ _id: id })
        })),
        replace(Class, "acquireReferenceLock", async () => true),
        replace(Section, "findById", (id) => ({
            session: async () => ({ _id: id })
        })),
        replace(Section, "acquireReferenceLock", async () => true),
        replace(AuditLog, "create", async (documents, options) => {
            events.push("audit");
            assert.equal(options.session, session);
            auditEvent = documents[0];
            return documents;
        })
    ];

    const run = async () => {
        const req = {
            params: { id: String(studentId) },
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
        getAuditEvent: () => auditEvent,
        run,
        restore() { restores.forEach((r) => r()); }
    };
};

test("updateStudent returns 409 Conflict when database throws duplicate key error during class assignment", async () => {
    const classId = new mongoose.Types.ObjectId();
    const duplicateError = makeDuplicateKeyError({ keyPattern: { linkedUser: 1 } });
    const harness = makeUpdateHarness({
        body: { class: classId.toString() },
        existingStudent: {
            class: null,
            section: null
        },
        updateError: duplicateError
    });

    try {
        const { res } = await harness.run();
        assert.equal(res.statusCode, 409);
        assert.deepEqual(res.body, {
            message: "A student is already linked to this user account"
        });
        assert.deepEqual(harness.events, ["start", "update", "abort", "end"]);
        assert.equal(harness.getAuditEvent(), null);
    } finally {
        harness.restore();
    }
});

test("updateStudent returns 409 Conflict when database throws duplicate key error during ordinary field update", async () => {
    const duplicateError = makeDuplicateKeyError({ keyPattern: { studentNumber: 1 } });
    const harness = makeUpdateHarness({
        body: { name: "Updated Name" },
        existingStudent: {
            name: "Old Name",
            class: null,
            section: null
        },
        updateError: duplicateError
    });

    try {
        const { res } = await harness.run();
        assert.equal(res.statusCode, 409);
        assert.deepEqual(res.body, {
            message: "A student with this student number already exists"
        });
        assert.deepEqual(harness.events, ["start", "update", "abort", "end"]);
        assert.equal(harness.getAuditEvent(), null);
    } finally {
        harness.restore();
    }
});

test("duplicate student tests remain strictly database-free", () => {
    assert.equal(mongoose.connection.readyState, 0);
});
