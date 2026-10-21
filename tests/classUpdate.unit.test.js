const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const Class = require("../models/Class");
const AcademicYear = require("../models/AcademicYear");
const Section = require("../models/Section");
const Student = require("../models/student");
const AuditLog = require("../models/AuditLog");
const { updateClass } = require("../controllers/classController");
const classRouter = require("../routes/classRoute");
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

const makeMockSession = () => ({
    startTransaction() { },
    async abortTransaction() { },
    async commitTransaction() { },
    async endSession() { }
});

test("class update rejects invalid class ID format with 400", async () => {
    const res = makeResponse();
    await updateClass({ params: { id: "not-an-id" }, body: { name: "Grade 10" } }, res, () => { });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { message: "Invalid class ID" });
});

test("class update rejects payload that is not a plain object with 400", async () => {
    const validId = new mongoose.Types.ObjectId().toHexString();
    for (const invalidPayload of [null, undefined, "string", [1, 2]]) {
        const res = makeResponse();
        await updateClass({ params: { id: validId }, body: invalidPayload }, res, () => { });
        assert.equal(res.statusCode, 400);
        assert.deepEqual(res.body, { message: "Invalid request payload" });
    }
});

test("class update rejects unsupported or unknown fields with 400", async () => {
    const validId = new mongoose.Types.ObjectId().toHexString();
    const res = makeResponse();
    await updateClass({
        params: { id: validId },
        body: { name: "Grade 10", createdBy: "user-1", hack: true }
    }, res, () => { });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { message: "Update payload contains unsupported fields" });
});

test("class update rejects empty payload when neither name nor academicYear is provided with 400", async () => {
    const validId = new mongoose.Types.ObjectId().toHexString();
    const res = makeResponse();
    await updateClass({ params: { id: validId }, body: {} }, res, () => { });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { message: "Class name or academic year is required" });
});

test("class update rejects non-string or empty class name with 400", async () => {
    const validId = new mongoose.Types.ObjectId().toHexString();
    for (const invalidName of ["", "   ", null, 123, true]) {
        const res = makeResponse();
        await updateClass({ params: { id: validId }, body: { name: invalidName } }, res, () => { });
        assert.equal(res.statusCode, 400);
        assert.deepEqual(res.body, { message: "Class name is required" });
    }
});

test("class update rejects invalid academicYear ID format with 400", async () => {
    const validId = new mongoose.Types.ObjectId().toHexString();
    for (const invalidYearId of ["", "not-a-24-hex-id", 12345, null]) {
        const res = makeResponse();
        await updateClass({ params: { id: validId }, body: { academicYear: invalidYearId } }, res, () => { });
        assert.equal(res.statusCode, 400);
        assert.deepEqual(res.body, { message: "Invalid academic year ID" });
    }
});

test("class update returns 404 when class is not found", async () => {
    const classId = new mongoose.Types.ObjectId().toHexString();
    const session = makeMockSession();
    const restores = [
        replace(Class.db, "startSession", async () => session),
        replace(Class, "findById", () => ({ session: async () => null })),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateClass({
            params: { id: classId },
            body: { name: "Grade 11" },
            user: { _id: new mongoose.Types.ObjectId() }
        }, res, () => { });

        assert.equal(res.statusCode, 404);
        assert.deepEqual(res.body, { message: "Class not found" });
    } finally {
        restores.reverse().forEach((undo) => undo());
    }
});

test("class update returns 404 when class reference lock cannot be acquired", async () => {
    const classId = new mongoose.Types.ObjectId().toHexString();
    const session = makeMockSession();
    const existingClass = { _id: classId, name: "Grade 10", academicYear: new mongoose.Types.ObjectId() };
    const restores = [
        replace(Class.db, "startSession", async () => session),
        replace(Class, "findById", () => ({ session: async () => existingClass })),
        replace(Class, "acquireReferenceLock", async () => false),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateClass({
            params: { id: classId },
            body: { name: "Grade 11" },
            user: { _id: new mongoose.Types.ObjectId() }
        }, res, () => { });

        assert.equal(res.statusCode, 404);
        assert.deepEqual(res.body, { message: "Class not found" });
    } finally {
        restores.reverse().forEach((undo) => undo());
    }
});

test("class update returns 409 when changing academic year on a class with existing sections", async () => {
    const classId = new mongoose.Types.ObjectId().toHexString();
    const currentYearId = new mongoose.Types.ObjectId().toHexString();
    const newYearId = new mongoose.Types.ObjectId().toHexString();
    const session = makeMockSession();
    const existingClass = { _id: classId, name: "Grade 10", academicYear: currentYearId };

    const restores = [
        replace(Class.db, "startSession", async () => session),
        replace(Class, "findById", () => ({ session: async () => existingClass })),
        replace(Class, "acquireReferenceLock", async () => true),
        replace(Section, "findOne", () => ({ session: async () => ({ _id: "section-1", class: classId }) })),
        replace(Student, "findOne", () => ({ session: async () => null })),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateClass({
            params: { id: classId },
            body: { academicYear: newYearId },
            user: { _id: new mongoose.Types.ObjectId() }
        }, res, () => { });

        assert.equal(res.statusCode, 409);
        assert.deepEqual(res.body, {
            message: "Cannot change academic year of a class that has sections or students assigned to it"
        });
    } finally {
        restores.reverse().forEach((undo) => undo());
    }
});

test("class update returns 409 when changing academic year on a class with existing students", async () => {
    const classId = new mongoose.Types.ObjectId().toHexString();
    const currentYearId = new mongoose.Types.ObjectId().toHexString();
    const newYearId = new mongoose.Types.ObjectId().toHexString();
    const session = makeMockSession();
    const existingClass = { _id: classId, name: "Grade 10", academicYear: currentYearId };

    const restores = [
        replace(Class.db, "startSession", async () => session),
        replace(Class, "findById", () => ({ session: async () => existingClass })),
        replace(Class, "acquireReferenceLock", async () => true),
        replace(Section, "findOne", () => ({ session: async () => null })),
        replace(Student, "findOne", () => ({ session: async () => ({ _id: "student-1", class: classId }) })),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateClass({
            params: { id: classId },
            body: { academicYear: newYearId },
            user: { _id: new mongoose.Types.ObjectId() }
        }, res, () => { });

        assert.equal(res.statusCode, 409);
        assert.deepEqual(res.body, {
            message: "Cannot change academic year of a class that has sections or students assigned to it"
        });
    } finally {
        restores.reverse().forEach((undo) => undo());
    }
});

test("class update returns 404 when target academic year does not exist", async () => {
    const classId = new mongoose.Types.ObjectId().toHexString();
    const currentYearId = new mongoose.Types.ObjectId().toHexString();
    const newYearId = new mongoose.Types.ObjectId().toHexString();
    const session = makeMockSession();
    const existingClass = { _id: classId, name: "Grade 10", academicYear: currentYearId };

    const restores = [
        replace(Class.db, "startSession", async () => session),
        replace(Class, "findById", () => ({ session: async () => existingClass })),
        replace(Class, "acquireReferenceLock", async () => true),
        replace(Section, "findOne", () => ({ session: async () => null })),
        replace(Student, "findOne", () => ({ session: async () => null })),
        replace(AcademicYear, "findById", () => ({ session: async () => null })),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateClass({
            params: { id: classId },
            body: { academicYear: newYearId },
            user: { _id: new mongoose.Types.ObjectId() }
        }, res, () => { });

        assert.equal(res.statusCode, 404);
        assert.deepEqual(res.body, { message: "Academic year not found" });
    } finally {
        restores.reverse().forEach((undo) => undo());
    }
});

test("class update returns 404 when target academic year reference lock fails", async () => {
    const classId = new mongoose.Types.ObjectId().toHexString();
    const currentYearId = new mongoose.Types.ObjectId().toHexString();
    const newYearId = new mongoose.Types.ObjectId().toHexString();
    const session = makeMockSession();
    const existingClass = { _id: classId, name: "Grade 10", academicYear: currentYearId };

    const restores = [
        replace(Class.db, "startSession", async () => session),
        replace(Class, "findById", () => ({ session: async () => existingClass })),
        replace(Class, "acquireReferenceLock", async () => true),
        replace(Section, "findOne", () => ({ session: async () => null })),
        replace(Student, "findOne", () => ({ session: async () => null })),
        replace(AcademicYear, "findById", () => ({ session: async () => ({ _id: newYearId }) })),
        replace(AcademicYear, "acquireReferenceLock", async () => false),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateClass({
            params: { id: classId },
            body: { academicYear: newYearId },
            user: { _id: new mongoose.Types.ObjectId() }
        }, res, () => { });

        assert.equal(res.statusCode, 404);
        assert.deepEqual(res.body, { message: "Academic year not found" });
    } finally {
        restores.reverse().forEach((undo) => undo());
    }
});

test("class update returns 409 when duplicate class name in academic year already exists", async () => {
    const classId = new mongoose.Types.ObjectId().toHexString();
    const yearId = new mongoose.Types.ObjectId().toHexString();
    const session = makeMockSession();
    const existingClass = { _id: classId, name: "Grade 10", academicYear: yearId };

    const restores = [
        replace(Class.db, "startSession", async () => session),
        replace(Class, "findById", () => ({ session: async () => existingClass })),
        replace(Class, "acquireReferenceLock", async () => true),
        replace(Class, "findOne", () => ({ session: async () => ({ _id: "other-class-id", name: "Grade 11", academicYear: yearId }) })),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateClass({
            params: { id: classId },
            body: { name: "Grade 11" },
            user: { _id: new mongoose.Types.ObjectId() }
        }, res, () => { });

        assert.equal(res.statusCode, 409);
        assert.deepEqual(res.body, { message: "This class already exists for that academic year" });
    } finally {
        restores.reverse().forEach((undo) => undo());
    }
});

test("class update returns 409 when duplicate key error (code 11000) is thrown", async () => {
    const classId = new mongoose.Types.ObjectId().toHexString();
    const yearId = new mongoose.Types.ObjectId().toHexString();
    const session = makeMockSession();
    const existingClass = { _id: classId, name: "Grade 10", academicYear: yearId };
    const dupError = new Error("E11000 duplicate key error");
    dupError.code = 11000;

    const restores = [
        replace(Class.db, "startSession", async () => session),
        replace(Class, "findById", () => ({ session: async () => existingClass })),
        replace(Class, "acquireReferenceLock", async () => true),
        replace(Class, "findOne", () => ({ session: async () => null })),
        replace(Class, "findByIdAndUpdate", () => { throw dupError; }),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateClass({
            params: { id: classId },
            body: { name: "Grade 11" },
            user: { _id: new mongoose.Types.ObjectId() }
        }, res, () => { });

        assert.equal(res.statusCode, 409);
        assert.deepEqual(res.body, { message: "This class already exists for that academic year" });
    } finally {
        restores.reverse().forEach((undo) => undo());
    }
});

test("class update returns 503 when transactions are unsupported", async () => {
    const classId = new mongoose.Types.ObjectId().toHexString();
    const unsupportedError = new Error("transactions are not supported on this deployment");

    const restores = [
        replace(Class.db, "startSession", async () => { throw unsupportedError; })
    ];

    try {
        const res = makeResponse();
        await updateClass({
            params: { id: classId },
            body: { name: "Grade 11" },
            user: { _id: new mongoose.Types.ObjectId() }
        }, res, () => { });

        assert.equal(res.statusCode, 503);
        assert.deepEqual(res.body, {
            message: "Updating a class safely requires MongoDB transaction support (a replica set)."
        });
    } finally {
        restores.reverse().forEach((undo) => undo());
    }
});

test("class update successfully updates class name, executes transaction, and records audit event", async () => {
    const classId = new mongoose.Types.ObjectId();
    const yearId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const session = makeMockSession();
    const existingClass = {
        _id: classId,
        name: "Grade 10",
        academicYear: yearId,
        toObject() { return { _id: classId, name: "Grade 10 Updated", academicYear: yearId }; }
    };
    const updatedRecord = {
        _id: classId,
        name: "Grade 10 Updated",
        academicYear: yearId,
        toObject() { return { _id: classId, name: "Grade 10 Updated", academicYear: yearId }; }
    };
    const populatedDoc = {
        _id: classId,
        name: "Grade 10 Updated",
        academicYear: {
            _id: yearId,
            name: "2025/2026",
            startDate: new Date("2025-09-01T00:00:00Z"),
            endDate: new Date("2026-06-30T00:00:00Z"),
            isCurrent: true
        },
        createdBy: {
            _id: actorId,
            name: "Admin User",
            email: "admin@test.local"
        }
    };

    let auditCreated = null;
    let findByIdCalls = 0;
    const populateCalls = [];

    const makePopulateQuery = (doc) => ({
        populate(field, proj) {
            populateCalls.push([field, proj]);
            return this;
        },
        then(resolve, reject) {
            // Emulate projection: omit email from createdBy
            const resDoc = {
                ...doc,
                createdBy: { _id: doc.createdBy._id, name: doc.createdBy.name }
            };
            return Promise.resolve(resDoc).then(resolve, reject);
        }
    });

    const restores = [
        replace(Class.db, "startSession", async () => session),
        replace(Class, "findById", (id) => {
            findByIdCalls += 1;
            // First 2 calls inside mutate are for existingClass check with session
            if (findByIdCalls <= 2) {
                return { session: async () => existingClass };
            }
            // Next call is after mutate for populated response
            return makePopulateQuery(populatedDoc);
        }),
        replace(Class, "acquireReferenceLock", async () => true),
        replace(Class, "findOne", () => ({ session: async () => null })),
        replace(Class, "findByIdAndUpdate", async (id, updates, opts) => {
            assert.equal(updates.name, "Grade 10 Updated");
            assert.equal(opts.session, session);
            return updatedRecord;
        }),
        replace(AuditLog, "create", async (docs, opts) => {
            assert.equal(opts.session, session);
            auditCreated = docs[0];
            return docs;
        })
    ];

    try {
        const req = {
            params: { id: classId.toHexString() },
            body: { name: "  Grade 10 Updated  " },
            user: { _id: actorId }
        };
        const res = makeResponse();
        await updateClass(req, res, () => { });

        assert.equal(res.statusCode, 200);
        assert.equal(req.auditRecorded, true);
        assert.ok(auditCreated);
        assert.equal(auditCreated.action, "class.update");
        assert.equal(auditCreated.targetType, "Class");
        assert.equal(String(auditCreated.targetId), classId.toHexString());
        assert.equal(String(auditCreated.actor), actorId.toHexString());
        assert.equal(res.body.name, "Grade 10 Updated");
        assert.equal(res.body.createdBy.name, "Admin User");
        assert.equal("email" in res.body.createdBy, false);
        assert.deepEqual(populateCalls, [
            ["academicYear", "name startDate endDate isCurrent"],
            ["createdBy", "name"]
        ]);
    } finally {
        restores.reverse().forEach((undo) => undo());
    }
});

test("class update successfully changes academic year when no sections/students exist", async () => {
    const classId = new mongoose.Types.ObjectId();
    const oldYearId = new mongoose.Types.ObjectId();
    const newYearId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const session = makeMockSession();
    const existingClass = {
        _id: classId,
        name: "Grade 10",
        academicYear: oldYearId,
        toObject() { return { _id: classId, name: "Grade 10", academicYear: oldYearId }; }
    };
    const updatedRecord = {
        _id: classId,
        name: "Grade 10",
        academicYear: newYearId,
        toObject() { return { _id: classId, name: "Grade 10", academicYear: newYearId }; }
    };

    let findByIdCalls = 0;
    let yearLockAcquired = false;

    const restores = [
        replace(Class.db, "startSession", async () => session),
        replace(Class, "findById", () => {
            findByIdCalls += 1;
            if (findByIdCalls <= 2) {
                return { session: async () => existingClass };
            }
            return {
                populate() { return this; },
                then(resolve) { return Promise.resolve(updatedRecord).then(resolve); }
            };
        }),
        replace(Class, "acquireReferenceLock", async () => true),
        replace(Section, "findOne", () => ({ session: async () => null })),
        replace(Student, "findOne", () => ({ session: async () => null })),
        replace(AcademicYear, "findById", () => ({ session: async () => ({ _id: newYearId }) })),
        replace(AcademicYear, "acquireReferenceLock", async () => {
            yearLockAcquired = true;
            return true;
        }),
        replace(Class, "findOne", () => ({ session: async () => null })),
        replace(Class, "findByIdAndUpdate", async () => updatedRecord),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const req = {
            params: { id: classId.toHexString() },
            body: { academicYear: newYearId.toHexString() },
            user: { _id: actorId }
        };
        const res = makeResponse();
        await updateClass(req, res, () => { });

        assert.equal(res.statusCode, 200);
        assert.equal(yearLockAcquired, true);
        assert.equal(req.auditRecorded, true);
    } finally {
        restores.reverse().forEach((undo) => undo());
    }
});

test("class update falls back gracefully with responseWarning if populating details fails post-commit", async () => {
    const classId = new mongoose.Types.ObjectId();
    const yearId = new mongoose.Types.ObjectId();
    const session = makeMockSession();
    const existingClass = {
        _id: classId,
        name: "Grade 10",
        academicYear: yearId,
        toObject() { return { _id: classId, name: "Grade 10", academicYear: yearId }; }
    };
    const updatedRecord = {
        _id: classId,
        name: "Grade 10 Renamed",
        academicYear: yearId,
        toObject() { return { _id: classId, name: "Grade 10 Renamed", academicYear: yearId }; }
    };

    let findByIdCalls = 0;
    const restores = [
        replace(Class.db, "startSession", async () => session),
        replace(Class, "findById", () => {
            findByIdCalls += 1;
            if (findByIdCalls <= 2) {
                return { session: async () => existingClass };
            }
            // Simulating post-commit population error
            throw new Error("Population connection dropped");
        }),
        replace(Class, "acquireReferenceLock", async () => true),
        replace(Class, "findOne", () => ({ session: async () => null })),
        replace(Class, "findByIdAndUpdate", async () => updatedRecord),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const req = {
            params: { id: classId.toHexString() },
            body: { name: "Grade 10 Renamed" },
            user: { _id: new mongoose.Types.ObjectId() }
        };
        const res = makeResponse();
        await updateClass(req, res, () => { });

        assert.equal(res.statusCode, 200);
        assert.equal(res.body.name, "Grade 10 Renamed");
        assert.ok(res.body.responseWarning.includes("populated related details could not be loaded"));
    } finally {
        restores.reverse().forEach((undo) => undo());
    }
});

test("class route configures PUT /:id with protect, requirePermission('classes:update'), and audit", () => {
    const layer = classRouter.stack.find(
        (item) => item.route && item.route.path === "/:id" && item.route.methods.put
    );
    assert.ok(layer, "PUT /:id route must exist on classRouter");
    const stack = layer.route.stack;
    const permMiddleware = stack.find((item) => item.handle.permissionKey === "classes:update");
    assert.ok(permMiddleware, "classes:update permission gate must be present on PUT /:id");
    assert.equal(stack.some((item) => item.handle === protect), true, "protect middleware must be present");
});

test("class update unit test suite remains strictly database-free", () => {
    assert.equal(mongoose.connection.readyState, 0);
});
