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

// =========================================================================
// 1. getEffectiveSectionCapacity unit tests
// =========================================================================
test("getEffectiveSectionCapacity returns integer capacity >= 1", () => {
    assert.equal(studentController.getEffectiveSectionCapacity({ capacity: 30 }), 30);
    assert.equal(studentController.getEffectiveSectionCapacity({ capacity: 1 }), 1);
    assert.equal(studentController.getEffectiveSectionCapacity({ capacity: 100 }), 100);
});

test("getEffectiveSectionCapacity falls back to 40 for missing or invalid capacity", () => {
    assert.equal(studentController.getEffectiveSectionCapacity(null), 40);
    assert.equal(studentController.getEffectiveSectionCapacity(undefined), 40);
    assert.equal(studentController.getEffectiveSectionCapacity({}), 40);
    assert.equal(studentController.getEffectiveSectionCapacity({ capacity: null }), 40);
    assert.equal(studentController.getEffectiveSectionCapacity({ capacity: undefined }), 40);
    assert.equal(studentController.getEffectiveSectionCapacity({ capacity: 0 }), 40);
    assert.equal(studentController.getEffectiveSectionCapacity({ capacity: -5 }), 40);
    assert.equal(studentController.getEffectiveSectionCapacity({ capacity: "30" }), 40);
    assert.equal(studentController.getEffectiveSectionCapacity({ capacity: 25.5 }), 40);
    assert.equal(studentController.getEffectiveSectionCapacity({ capacity: NaN }), 40);
});

// =========================================================================
// 2. createStudent capacity enforcement harness and tests
// =========================================================================
const makeCreateHarness = ({
    body,
    sectionRecord,
    classRecords = {},
    enrolledCount = 0,
    classLockOutcome = true,
    sectionLockOutcome = true
} = {}) => {
    const actorId = new mongoose.Types.ObjectId();
    const events = [];
    const classLockCalls = [];
    const sectionLockCalls = [];
    let countQuery = null;
    const session = {
        startTransaction() { events.push("start"); },
        async abortTransaction() { events.push("abort"); },
        async commitTransaction() { events.push("commit"); },
        async endSession() { events.push("end"); }
    };
    let createdPayload = null;
    let auditEvent = null;

    const restores = [
        replace(Student.db, "startSession", async () => session),
        replace(Student, "create", async (docs) => {
            events.push("create");
            createdPayload = docs[0];
            return [{ _id: new mongoose.Types.ObjectId(), ...createdPayload }];
        }),
        replace(Student, "countDocuments", (query) => {
            countQuery = query;
            return {
                session: async () => {
                    events.push("count");
                    return typeof enrolledCount === "function" ? enrolledCount(query) : enrolledCount;
                }
            };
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
            events.push("sectionLock");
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
        classLockCalls,
        sectionLockCalls,
        getCountQuery: () => countQuery,
        getCreatedPayload: () => createdPayload,
        getAuditEvent: () => auditEvent,
        run,
        restore() { restores.forEach((r) => r()); }
    };
};

test("createStudent succeeds when section is below capacity", async () => {
    const classId = new mongoose.Types.ObjectId();
    const sectionId = new mongoose.Types.ObjectId();
    const harness = makeCreateHarness({
        body: {
            name: "Alice",
            age: 20,
            department: "Computer Science",
            year: 2,
            class: classId.toString(),
            section: sectionId.toString()
        },
        sectionRecord: { _id: sectionId, class: classId, capacity: 25 },
        enrolledCount: 24
    });

    try {
        const { res } = await harness.run();
        assert.equal(res.statusCode, 201);
        assert.equal(harness.getCreatedPayload().section, sectionId.toString());
        assert.deepEqual(harness.getCountQuery(), { section: sectionId });
        assert.deepEqual(harness.events, ["start", "sectionLock", "count", "create", "audit", "commit", "end"]);
        assert.equal(harness.getAuditEvent().action, "student.create");
    } finally {
        harness.restore();
    }
});

test("createStudent rejects with 409 when section is exactly at capacity", async () => {
    const classId = new mongoose.Types.ObjectId();
    const sectionId = new mongoose.Types.ObjectId();
    const harness = makeCreateHarness({
        body: {
            name: "Bob",
            age: 21,
            department: "Electrical Engineering",
            year: 3,
            class: classId.toString(),
            section: sectionId.toString()
        },
        sectionRecord: { _id: sectionId, class: classId, capacity: 25 },
        enrolledCount: 25
    });

    try {
        const { res } = await harness.run();
        assert.equal(res.statusCode, 409);
        assert.deepEqual(res.body, {
            message: "The selected section has reached its maximum capacity of 25"
        });
        assert.deepEqual(harness.events, ["start", "sectionLock", "count", "abort", "end"]);
        assert.equal(harness.getAuditEvent(), null);
    } finally {
        harness.restore();
    }
});

test("createStudent rejects with 409 and fallback capacity 40 for legacy section with missing capacity", async () => {
    const classId = new mongoose.Types.ObjectId();
    const sectionId = new mongoose.Types.ObjectId();
    const harness = makeCreateHarness({
        body: {
            name: "Charlie",
            age: 22,
            department: "Software Engineering",
            year: 4,
            class: classId.toString(),
            section: sectionId.toString()
        },
        sectionRecord: { _id: sectionId, class: classId },
        enrolledCount: 40
    });

    try {
        const { res } = await harness.run();
        assert.equal(res.statusCode, 409);
        assert.deepEqual(res.body, {
            message: "The selected section has reached its maximum capacity of 40"
        });
        assert.deepEqual(harness.events, ["start", "sectionLock", "count", "abort", "end"]);
    } finally {
        harness.restore();
    }
});

test("createStudent acquires Section reference lock before counting documents", async () => {
    const classId = new mongoose.Types.ObjectId();
    const sectionId = new mongoose.Types.ObjectId();
    const harness = makeCreateHarness({
        body: {
            name: "David",
            age: 19,
            department: "Civil Engineering",
            year: 1,
            class: classId.toString(),
            section: sectionId.toString()
        },
        sectionRecord: { _id: sectionId, class: classId, capacity: 30 },
        enrolledCount: 10
    });

    try {
        await harness.run();
        const lockIndex = harness.events.indexOf("sectionLock");
        const countIndex = harness.events.indexOf("count");
        assert.ok(lockIndex >= 0, "Section reference lock must be acquired");
        assert.ok(countIndex >= 0, "countDocuments must be executed");
        assert.ok(lockIndex < countIndex, "Lock must be acquired BEFORE countDocuments");
    } finally {
        harness.restore();
    }
});

test("createStudent without section succeeds without capacity check", async () => {
    const classId = new mongoose.Types.ObjectId();
    const harness = makeCreateHarness({
        body: {
            name: "Eve",
            age: 20,
            department: "Mechanical Engineering",
            year: 2,
            class: classId.toString()
        }
    });

    try {
        const { res } = await harness.run();
        assert.equal(res.statusCode, 201);
        assert.equal(harness.getCountQuery(), null);
        assert.equal(harness.events.includes("count"), false);
    } finally {
        harness.restore();
    }
});

test("createStudent rejects section class mismatch with 400 before capacity check", async () => {
    const classA = new mongoose.Types.ObjectId();
    const classB = new mongoose.Types.ObjectId();
    const sectionInClassB = new mongoose.Types.ObjectId();
    const harness = makeCreateHarness({
        body: {
            name: "Frank",
            age: 20,
            department: "Chemical Engineering",
            year: 2,
            class: classA.toString(),
            section: sectionInClassB.toString()
        },
        sectionRecord: { _id: sectionInClassB, class: classB, capacity: 30 },
        enrolledCount: 50
    });

    try {
        const { res } = await harness.run();
        assert.equal(res.statusCode, 400);
        assert.deepEqual(res.body, {
            message: "The selected section does not belong to the selected class"
        });
        assert.equal(harness.events.includes("count"), false);
    } finally {
        harness.restore();
    }
});

// =========================================================================
// 3. updateStudent capacity enforcement harness and tests
// =========================================================================
const makeUpdateHarness = ({
    studentIdInput,
    body,
    existingStudent,
    sectionRecords = {},
    classRecords = {},
    enrolledCounts = {},
    classLockOutcome = true,
    sectionLockOutcome = true
} = {}) => {
    const studentId = studentIdInput !== undefined
        ? (mongoose.isValidObjectId(studentIdInput) ? new mongoose.Types.ObjectId(studentIdInput) : studentIdInput)
        : new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const events = [];
    const classLockCalls = [];
    const sectionLockCalls = [];
    const countQueries = [];
    let sessionStarts = 0;
    const session = {
        startTransaction() { events.push("start"); },
        async abortTransaction() { events.push("abort"); },
        async commitTransaction() { events.push("commit"); },
        async endSession() { events.push("end"); }
    };
    let capturedUpdate = null;
    let auditEvent = null;

    const restores = [
        replace(Student.db, "startSession", async () => {
            sessionStarts += 1;
            return session;
        }),
        replace(Student, "findById", (id) => ({
            session: async () => existingStudent,
            populate() {
                return {
                    populate() {
                        return Promise.resolve({ _id: id, ...existingStudent, ...capturedUpdate });
                    }
                };
            }
        })),
        replace(Student, "countDocuments", (query) => {
            countQueries.push(query);
            return {
                session: async () => {
                    events.push("count");
                    const secIdStr = String(query.section);
                    return enrolledCounts[secIdStr] ?? 0;
                }
            };
        }),
        replace(Student, "findByIdAndUpdate", async (id, update) => {
            events.push("update");
            capturedUpdate = update;
            return { _id: studentId, ...existingStudent, ...update };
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
                const idStr = String(id);
                if (idStr in sectionRecords) return sectionRecords[idStr];
                return { _id: id };
            }
        })),
        replace(Section, "acquireReferenceLock", async (id) => {
            events.push("sectionLock");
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
        sessionStarts: () => sessionStarts,
        classLockCalls,
        sectionLockCalls,
        countQueries,
        getCapturedUpdate: () => capturedUpdate,
        getAuditEvent: () => auditEvent,
        run,
        restore() { restores.forEach((r) => r()); }
    };
};

test("updateStudent moving student to another section below capacity succeeds with 200", async () => {
    const classId = new mongoose.Types.ObjectId();
    const sectionA = new mongoose.Types.ObjectId();
    const sectionB = new mongoose.Types.ObjectId();
    const harness = makeUpdateHarness({
        body: { section: sectionB.toString() },
        existingStudent: {
            class: classId,
            section: sectionA
        },
        sectionRecords: {
            [sectionB.toString()]: { _id: sectionB, class: classId, capacity: 35 }
        },
        enrolledCounts: {
            [sectionB.toString()]: 34
        }
    });

    try {
        const { res } = await harness.run();
        assert.equal(res.statusCode, 200);
        assert.deepEqual(harness.getCapturedUpdate(), { section: sectionB.toString() });
        assert.deepEqual(harness.countQueries, [{ section: sectionB }]);
        assert.deepEqual(harness.events, ["start", "sectionLock", "count", "update", "audit", "commit", "end"]);
        assert.equal(harness.getAuditEvent().action, "student.update");
    } finally {
        harness.restore();
    }
});

test("updateStudent moving student to another section at capacity is rejected with 409", async () => {
    const classId = new mongoose.Types.ObjectId();
    const sectionA = new mongoose.Types.ObjectId();
    const sectionB = new mongoose.Types.ObjectId();
    const harness = makeUpdateHarness({
        body: { section: sectionB.toString() },
        existingStudent: {
            class: classId,
            section: sectionA
        },
        sectionRecords: {
            [sectionB.toString()]: { _id: sectionB, class: classId, capacity: 35 }
        },
        enrolledCounts: {
            [sectionB.toString()]: 35
        }
    });

    try {
        const { res } = await harness.run();
        assert.equal(res.statusCode, 409);
        assert.deepEqual(res.body, {
            message: "The selected section has reached its maximum capacity of 35"
        });
        assert.deepEqual(harness.events, ["start", "sectionLock", "count", "abort", "end"]);
        assert.equal(harness.getAuditEvent(), null);
    } finally {
        harness.restore();
    }
});

test("updateStudent assigning section from null to a section at capacity is rejected with 409", async () => {
    const classId = new mongoose.Types.ObjectId();
    const sectionId = new mongoose.Types.ObjectId();
    const harness = makeUpdateHarness({
        body: { section: sectionId.toString() },
        existingStudent: {
            class: classId,
            section: null
        },
        sectionRecords: {
            [sectionId.toString()]: { _id: sectionId, class: classId, capacity: 20 }
        },
        enrolledCounts: {
            [sectionId.toString()]: 20
        }
    });

    try {
        const { res } = await harness.run();
        assert.equal(res.statusCode, 409);
        assert.deepEqual(res.body, {
            message: "The selected section has reached its maximum capacity of 20"
        });
        assert.deepEqual(harness.events, ["start", "sectionLock", "count", "abort", "end"]);
    } finally {
        harness.restore();
    }
});

test("updateStudent keeping the same section succeeds even if section is at or above capacity", async () => {
    const classId = new mongoose.Types.ObjectId();
    const sectionA = new mongoose.Types.ObjectId();
    const harness = makeUpdateHarness({
        body: {
            name: "Updated Name",
            section: sectionA.toString()
        },
        existingStudent: {
            name: "Old Name",
            class: classId,
            section: sectionA
        },
        sectionRecords: {
            [sectionA.toString()]: { _id: sectionA, class: classId, capacity: 20 }
        },
        enrolledCounts: {
            [sectionA.toString()]: 25
        }
    });

    try {
        const { res } = await harness.run();
        assert.equal(res.statusCode, 200);
        assert.equal(harness.countQueries.length, 0);
        assert.equal(harness.events.includes("count"), false);
        assert.equal(harness.events.includes("update"), true);
        assert.equal(harness.events.includes("commit"), true);
    } finally {
        harness.restore();
    }
});

test("updateStudent unsetting section (section: null) succeeds even if old section is at capacity", async () => {
    const classId = new mongoose.Types.ObjectId();
    const sectionA = new mongoose.Types.ObjectId();
    const harness = makeUpdateHarness({
        body: { section: null },
        existingStudent: {
            class: classId,
            section: sectionA
        },
        sectionRecords: {
            [sectionA.toString()]: { _id: sectionA, class: classId, capacity: 15 }
        },
        enrolledCounts: {
            [sectionA.toString()]: 15
        }
    });

    try {
        const { res } = await harness.run();
        assert.equal(res.statusCode, 200);
        assert.deepEqual(harness.getCapturedUpdate(), { section: null });
        assert.equal(harness.countQueries.length, 0);
        assert.equal(harness.events.includes("count"), false);
        assert.equal(harness.events.includes("commit"), true);
    } finally {
        harness.restore();
    }
});

test("updateStudent rejects class/section mismatch with 400 before capacity check", async () => {
    const classA = new mongoose.Types.ObjectId();
    const classB = new mongoose.Types.ObjectId();
    const sectionInClassB = new mongoose.Types.ObjectId();
    const harness = makeUpdateHarness({
        body: { section: sectionInClassB.toString() },
        existingStudent: {
            class: classA,
            section: null
        },
        sectionRecords: {
            [sectionInClassB.toString()]: { _id: sectionInClassB, class: classB, capacity: 10 }
        },
        enrolledCounts: {
            [sectionInClassB.toString()]: 15
        }
    });

    try {
        const { res } = await harness.run();
        assert.equal(res.statusCode, 400);
        assert.deepEqual(res.body, {
            message: "The selected section does not belong to the selected class"
        });
        assert.equal(harness.events.includes("count"), false);
    } finally {
        harness.restore();
    }
});

test("updateStudent acquires section reference lock before countDocuments during section change", async () => {
    const classId = new mongoose.Types.ObjectId();
    const sectionA = new mongoose.Types.ObjectId();
    const sectionB = new mongoose.Types.ObjectId();
    const harness = makeUpdateHarness({
        body: { section: sectionB.toString() },
        existingStudent: {
            class: classId,
            section: sectionA
        },
        sectionRecords: {
            [sectionB.toString()]: { _id: sectionB, class: classId, capacity: 30 }
        },
        enrolledCounts: {
            [sectionB.toString()]: 10
        }
    });

    try {
        await harness.run();
        const lockIndex = harness.events.indexOf("sectionLock");
        const countIndex = harness.events.indexOf("count");
        assert.ok(lockIndex >= 0, "Section reference lock must be acquired");
        assert.ok(countIndex >= 0, "countDocuments must be executed");
        assert.ok(lockIndex < countIndex, "Lock must be acquired BEFORE countDocuments");
    } finally {
        harness.restore();
    }
});
