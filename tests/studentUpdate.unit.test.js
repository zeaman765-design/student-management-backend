const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const Student = require("../models/student");
const Class = require("../models/Class");
const Section = require("../models/Section");
const AuditLog = require("../models/AuditLog");
const studentController = require("../controllers/studentController");
const protect = require("../middleware/authMiddleware");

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
    studentIdInput,
    body,
    existingStudent,
    sectionRecord,
    classRecords = {},
    populatedStudent,
    classLockOutcome = true,
    sectionLockOutcome = true,
    findError,
    updateError
} = {}) => {
    const studentId = studentIdInput !== undefined
        ? (mongoose.isValidObjectId(studentIdInput) ? new mongoose.Types.ObjectId(studentIdInput) : studentIdInput)
        : new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const events = [];
    const classLockCalls = [];
    const sectionLockCalls = [];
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
    let findByIdCalls = 0;

    const restores = [
        replace(Student.db, "startSession", async () => {
            sessionStarts += 1;
            return session;
        }),
        replace(Student, "findById", (id) => {
            findByIdCalls += 1;
            if (findError) throw findError;
            if (findByIdCalls === 1 && existingStudent !== undefined) {
                return { session: async () => existingStudent };
            }
            if (populatedStudent !== undefined) {
                return {
                    populate(field1, proj1) {
                        return {
                            populate(field2, proj2) {
                                return Promise.resolve(populatedStudent);
                            }
                        };
                    }
                };
            }
            return { session: async () => existingStudent };
        }),
        replace(Student, "countDocuments", () => ({
            session: async () => 0
        })),
        replace(Student, "findByIdAndUpdate", async (id, update, options) => {
            events.push("update");
            if (updateError) throw updateError;
            assert.equal(String(id), String(studentId));
            capturedUpdate = update;
            capturedOptions = options;
            return { _id: studentId, name: "Updated Student", ...update };
        }),
        replace(Class, "findById", (id) => ({
            session: async () => {
                const idStr = String(id);
                if (idStr in classRecords) return classRecords[idStr];
                return { _id: id };
            }
        })),
        replace(Class, "acquireReferenceLock", async (id) => {
            classLockCalls.push(String(id));
            return typeof classLockOutcome === "function" ? classLockOutcome(id) : classLockOutcome;
        }),
        replace(Section, "findById", (id) => ({
            session: async () => {
                if (sectionRecord !== undefined) return sectionRecord;
                return { _id: id };
            }
        })),
        replace(Section, "acquireReferenceLock", async (id) => {
            sectionLockCalls.push(String(id));
            return typeof sectionLockOutcome === "function" ? sectionLockOutcome(id) : sectionLockOutcome;
        }),
        replace(AuditLog, "create", async (documents, options) => {
            events.push("audit");
            assert.equal(options.session, session);
            auditEvent = documents[0];
            return documents;
        })
    ];

    const run = async (customParams) => {
        const req = {
            params: customParams || { id: String(studentId) },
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
        classLockCalls,
        sectionLockCalls,
        run,
        get capturedUpdate() { return capturedUpdate; },
        get capturedOptions() { return capturedOptions; },
        get auditEvent() { return auditEvent; },
        get sessionStarts() { return sessionStarts; },
        restore() { restores.reverse().forEach((undo) => undo()); }
    };
};

// ---------------------------------------------------------------------------
// Allowlist & Identity Immutability
// ---------------------------------------------------------------------------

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
        assert.equal(harness.auditEvent.targetId.toString(), harness.studentId.toString());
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

// ---------------------------------------------------------------------------
// Parameter & Payload Validation
// ---------------------------------------------------------------------------

test("student update rejects invalid student ID parameter with 400", async () => {
    const invalidIds = ["not-hex", "12345", "507f1f77bcf86cd79943901", "507f1f77bcf86cd79943901zz", ""];
    for (const invalidId of invalidIds) {
        const harness = makeHarness({
            studentIdInput: invalidId,
            body: { name: "Student Name" }
        });

        try {
            const { res, forwarded } = await harness.run({ id: invalidId });
            assert.deepEqual(forwarded, []);
            assert.equal(res.statusCode, 400, `Expected 400 for studentId: "${invalidId}"`);
            assert.deepEqual(res.body, { message: "Invalid student ID" });
            assert.equal(harness.sessionStarts, 0);
        } finally {
            harness.restore();
        }
    }
});

test("student update rejects invalid class ID with 400", async () => {
    const invalidClassIds = ["not-an-id", "123", true, {}, "507f1f77bcf86cd79943901zz"];
    for (const invalidClassId of invalidClassIds) {
        const harness = makeHarness({
            body: { name: "Student Name", class: invalidClassId }
        });

        try {
            const { res, forwarded } = await harness.run();
            assert.deepEqual(forwarded, []);
            assert.equal(res.statusCode, 400);
            assert.deepEqual(res.body, { message: "Invalid class ID" });
            assert.equal(harness.sessionStarts, 0);
        } finally {
            harness.restore();
        }
    }
});

test("student update rejects invalid section ID with 400", async () => {
    const invalidSectionIds = ["not-an-id", "123", true, {}, "507f1f77bcf86cd79943901zz"];
    for (const invalidSectionId of invalidSectionIds) {
        const harness = makeHarness({
            body: { name: "Student Name", section: invalidSectionId }
        });

        try {
            const { res, forwarded } = await harness.run();
            assert.deepEqual(forwarded, []);
            assert.equal(res.statusCode, 400);
            assert.deepEqual(res.body, { message: "Invalid section ID" });
            assert.equal(harness.sessionStarts, 0);
        } finally {
            harness.restore();
        }
    }
});

test("student update returns 404 when student record is not found", async () => {
    const newClassId = new mongoose.Types.ObjectId();
    const harness = makeHarness({
        body: { class: newClassId.toString() },
        existingStudent: null
    });

    try {
        const { res, forwarded } = await harness.run();
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 404);
        assert.deepEqual(res.body, { message: "Student not found" });
    } finally {
        harness.restore();
    }
});

test("student update returns 404 when target class is not found", async () => {
    const oldClassId = new mongoose.Types.ObjectId();
    const missingClassId = new mongoose.Types.ObjectId();
    const harness = makeHarness({
        body: { class: missingClassId.toString() },
        existingStudent: { _id: new mongoose.Types.ObjectId(), class: oldClassId, section: null },
        classRecords: { [String(missingClassId)]: null }
    });

    try {
        const { res, forwarded } = await harness.run();
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 404);
        assert.deepEqual(res.body, { message: "Class not found" });
    } finally {
        harness.restore();
    }
});

test("student update returns 404 when target section is not found", async () => {
    const classId = new mongoose.Types.ObjectId();
    const missingSectionId = new mongoose.Types.ObjectId();
    const harness = makeHarness({
        body: { class: classId.toString(), section: missingSectionId.toString() },
        existingStudent: { _id: new mongoose.Types.ObjectId(), class: classId, section: null },
        sectionRecord: null
    });

    try {
        const { res, forwarded } = await harness.run();
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 404);
        assert.deepEqual(res.body, { message: "Section not found" });
    } finally {
        harness.restore();
    }
});

test("student update returns 400 when selected section does not belong to selected class", async () => {
    const classA = new mongoose.Types.ObjectId();
    const classB = new mongoose.Types.ObjectId();
    const sectionInClassB = new mongoose.Types.ObjectId();
    const harness = makeHarness({
        body: { class: classA.toString(), section: sectionInClassB.toString() },
        existingStudent: { _id: new mongoose.Types.ObjectId(), class: classA, section: null },
        sectionRecord: { _id: sectionInClassB, class: classB }
    });

    try {
        const { res, forwarded } = await harness.run();
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 400);
        assert.deepEqual(res.body, { message: "The selected section does not belong to the selected class" });
    } finally {
        harness.restore();
    }
});

test("student update returns 400 when assigning a section without any class", async () => {
    const sectionId = new mongoose.Types.ObjectId();
    const harness = makeHarness({
        body: { class: null, section: sectionId.toString() },
        existingStudent: { _id: new mongoose.Types.ObjectId(), class: null, section: null },
        sectionRecord: { _id: sectionId, class: new mongoose.Types.ObjectId() }
    });

    try {
        const { res, forwarded } = await harness.run();
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 400);
        assert.deepEqual(res.body, { message: "The selected section does not belong to the selected class" });
    } finally {
        harness.restore();
    }
});

// ---------------------------------------------------------------------------
// Lock Ordering & Concurrency Protections
// ---------------------------------------------------------------------------

test("student transfer acquires class reference locks in lexicographical order", async () => {
    const idA = "507f1f77bcf86cd799439001";
    const idB = "507f1f77bcf86cd799439099";
    // Student moving from idB to idA: lock order must still be idA then idB
    const harness = makeHarness({
        body: { class: idA },
        existingStudent: { _id: new mongoose.Types.ObjectId(), class: idB, section: null }
    });

    try {
        const { res, forwarded } = await harness.run();
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 200);
        assert.deepEqual(harness.classLockCalls, [idA, idB]);
    } finally {
        harness.restore();
    }
});

test("student transfer acquires section reference lock", async () => {
    const classId = new mongoose.Types.ObjectId();
    const sectionId = new mongoose.Types.ObjectId();
    const harness = makeHarness({
        body: { class: classId.toString(), section: sectionId.toString() },
        existingStudent: { _id: new mongoose.Types.ObjectId(), class: classId, section: null },
        sectionRecord: { _id: sectionId, class: classId }
    });

    try {
        const { res, forwarded } = await harness.run();
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 200);
        assert.deepEqual(harness.sectionLockCalls, [sectionId.toString()]);
    } finally {
        harness.restore();
    }
});

test("unsetting section (section: null) while keeping class succeeds without section lock", async () => {
    const classId = new mongoose.Types.ObjectId();
    const oldSectionId = new mongoose.Types.ObjectId();
    const harness = makeHarness({
        body: { section: null },
        existingStudent: { _id: new mongoose.Types.ObjectId(), class: classId, section: oldSectionId }
    });

    try {
        const { res, forwarded } = await harness.run();
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 200);
        assert.deepEqual(harness.capturedUpdate, { section: null });
        assert.equal(harness.sectionLockCalls.length, 0);
    } finally {
        harness.restore();
    }
});

// ---------------------------------------------------------------------------
// Populated Response & Audit Atomicity
// ---------------------------------------------------------------------------

test("student update returns populated class and section response when populate query succeeds", async () => {
    const classId = new mongoose.Types.ObjectId();
    const sectionId = new mongoose.Types.ObjectId();
    const studentObjectId = new mongoose.Types.ObjectId();
    const populated = {
        _id: studentObjectId,
        name: "Populated Student",
        age: 20,
        department: "Computer Science",
        year: 2,
        class: { _id: classId, name: "Grade 11" },
        section: { _id: sectionId, name: "Section A", capacity: 35 }
    };

    const harness = makeHarness({
        studentIdInput: studentObjectId.toString(),
        body: { name: "Populated Student" },
        populatedStudent: populated
    });

    try {
        const { res, forwarded } = await harness.run();
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 200);
        assert.deepEqual(res.body, populated);
        assert.equal(harness.auditEvent.action, "student.update");
        assert.equal(harness.auditEvent.targetType, "Student");
    } finally {
        harness.restore();
    }
});

// ---------------------------------------------------------------------------
// Transaction Error Mapping
// ---------------------------------------------------------------------------

test("student update maps replica set unsupported error to 503", async () => {
    const classId = new mongoose.Types.ObjectId();
    const unsupportedError = Object.assign(new Error("replica set required"), { codeName: "IllegalOperation" });
    const harness = makeHarness({
        body: { class: classId.toString() },
        findError: unsupportedError
    });

    try {
        const { res, forwarded } = await harness.run();
        assert.equal(forwarded.length, 1);
        assert.equal(forwarded[0].statusCode, 503);
        assert.ok(forwarded[0].message.includes("requires MongoDB transaction support"));
    } finally {
        harness.restore();
    }
});

test("student update maps transient transaction conflict to 409", async () => {
    const classId = new mongoose.Types.ObjectId();
    const conflictError = Object.assign(new Error("Write conflict"), { code: 112, codeName: "WriteConflict" });
    const harness = makeHarness({
        body: { class: classId.toString() },
        findError: conflictError
    });

    try {
        const { res, forwarded } = await harness.run();
        assert.equal(forwarded.length, 1);
        assert.equal(forwarded[0].statusCode, 409);
        assert.ok(forwarded[0].message.includes("changed while"));
    } finally {
        harness.restore();
    }
});

test("student update maps Mongoose validation errors to 400", async () => {
    const validationError = Object.assign(new Error("Validation failed"), {
        name: "ValidationError",
        errors: {
            age: { message: "Age must be between 15 and 100" }
        }
    });
    const harness = makeHarness({
        body: { age: 10 },
        updateError: validationError
    });

    try {
        const { res, forwarded } = await harness.run();
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 400);
        assert.ok(res.body.message.includes("Age must be between 15 and 100"));
    } finally {
        harness.restore();
    }
});

test("student update maps Mongoose CastError to 400", async () => {
    const castError = Object.assign(new Error("Cast to Number failed"), { name: "CastError" });
    const harness = makeHarness({
        body: { age: "invalid-number" },
        updateError: castError
    });

    try {
        const { res, forwarded } = await harness.run();
        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 400);
        assert.deepEqual(res.body, { message: "Invalid request data" });
    } finally {
        harness.restore();
    }
});

// ---------------------------------------------------------------------------
// Route & Middleware Verification
// ---------------------------------------------------------------------------

test("student update route requires protect, requirePermission('students:update'), and audit middleware", () => {
    const studentRouter = require("../routes/studentRoute");
    const routeLayer = studentRouter.stack.find(
        (layer) => layer.route && layer.route.path === "/:id" && layer.route.methods.put
    );
    assert.ok(routeLayer, "PUT /:id route exists on studentRouter");
    const stack = routeLayer.route.stack;
    assert.ok(stack.length >= 3, "Route has auth, permission, and audit middleware handlers");

    assert.equal(stack.some((item) => item.handle === protect), true, "Route requires authentication (protect middleware)");

    const permHandler = stack.find((item) => item.handle.permissionKey === "students:update");
    assert.ok(permHandler, "Route requires students:update permission");

    assert.ok(stack.at(-1).handle, "terminal audit-wrapped handler must exist");
});
