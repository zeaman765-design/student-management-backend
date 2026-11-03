"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const Section = require("../models/Section");
const Class = require("../models/Class");
const Student = require("../models/student");
const AuditLog = require("../models/AuditLog");
const { updateSection } = require("../controllers/sectionController");
const sectionRouter = require("../routes/sectionRoute");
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

// ── 1. Route and Middleware Registration ─────────────────────────────────────

test("section route registers PUT /:id with protect and requirePermission('sections:update')", () => {
    const layer = sectionRouter.stack.find(
        (l) => l.route && l.route.path === "/:id" && l.route.methods.put
    );
    assert.ok(layer, "PUT /:id route must be registered");

    const stack = layer.route.stack;
    const permMiddleware = stack.find((item) => item.handle.permissionKey === "sections:update");
    assert.ok(permMiddleware, "Route must require sections:update permission");

    assert.equal(stack.some((item) => item.handle === protect), true, "protect middleware must be present");
});

// ── 2. Request Validation ───────────────────────────────────────────────────

test("section update rejects invalid section ID format with 400", async () => {
    const res = makeResponse();
    await updateSection({ params: { id: "invalid-id" }, body: { name: "Section B" } }, res, () => { });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { message: "Invalid section ID" });
});

test("section update rejects payload that is not a plain object with 400", async () => {
    const validId = new mongoose.Types.ObjectId().toHexString();
    for (const invalidPayload of [null, undefined, "string", [1, 2]]) {
        const res = makeResponse();
        await updateSection({ params: { id: validId }, body: invalidPayload }, res, () => { });
        assert.equal(res.statusCode, 400);
        assert.deepEqual(res.body, { message: "Invalid request payload" });
    }
});

test("section update rejects unsupported or unknown fields with 400", async () => {
    const validId = new mongoose.Types.ObjectId().toHexString();
    const res = makeResponse();
    await updateSection({
        params: { id: validId },
        body: { name: "Section B", createdBy: "user-1", hack: true }
    }, res, () => { });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { message: "Update payload contains unsupported fields" });
});

test("section update rejects empty payload when neither name, capacity, nor classId is provided with 400", async () => {
    const validId = new mongoose.Types.ObjectId().toHexString();
    const res = makeResponse();
    await updateSection({ params: { id: validId }, body: {} }, res, () => { });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { message: "Section name, capacity, or class ID is required" });
});

test("section update rejects non-string or empty section name with 400", async () => {
    const validId = new mongoose.Types.ObjectId().toHexString();
    for (const invalidName of ["", "   ", null, 123, true]) {
        const res = makeResponse();
        await updateSection({ params: { id: validId }, body: { name: invalidName } }, res, () => { });
        assert.equal(res.statusCode, 400);
        assert.deepEqual(res.body, { message: "Section name is required" });
    }
});

test("section update rejects invalid capacity (non-integer, zero, negative, or string) with 400", async () => {
    const validId = new mongoose.Types.ObjectId().toHexString();
    for (const invalidCapacity of [0, -5, 3.14, "40", null, true]) {
        const res = makeResponse();
        await updateSection({ params: { id: validId }, body: { capacity: invalidCapacity } }, res, () => { });
        assert.equal(res.statusCode, 400);
        assert.deepEqual(res.body, { message: "Capacity must be a positive integer" });
    }
});

test("section update rejects invalid class ID format with 400", async () => {
    const validId = new mongoose.Types.ObjectId().toHexString();
    for (const invalidClassId of ["", "not-a-24-hex-id", 12345, null]) {
        const res = makeResponse();
        await updateSection({ params: { id: validId }, body: { classId: invalidClassId } }, res, () => { });
        assert.equal(res.statusCode, 400);
        assert.deepEqual(res.body, { message: "Invalid class ID" });
    }
});

// ── 3. Section Existence and Lock Verification ───────────────────────────────

test("section update returns 404 when section is not found", async () => {
    const sectionId = new mongoose.Types.ObjectId().toHexString();
    const actorId = new mongoose.Types.ObjectId();
    const session = makeMockSession();
    const restores = [
        replace(Section.db, "startSession", async () => session),
        replace(Section, "findById", () => ({ session: async () => null })),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateSection({
            params: { id: sectionId },
            body: { name: "Section B" },
            user: { _id: actorId }
        }, res, () => { });
        assert.equal(res.statusCode, 404);
        assert.deepEqual(res.body, { message: "Section not found" });
    } finally {
        restores.forEach((r) => r());
    }
});

test("section update acquires Section reference lock inside transaction session", async () => {
    const sectionId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const existingSection = { _id: sectionId, name: "Section A", class: classId, capacity: 40 };

    let lockCalled = false;
    let lockSession = null;
    let lockId = null;

    const session = makeMockSession();
    const restores = [
        replace(Section.db, "startSession", async () => session),
        replace(Section, "findById", () => ({
            session: async () => existingSection,
            populate: () => ({ populate: async () => ({ ...existingSection, name: "Section B" }) })
        })),
        replace(Section, "acquireReferenceLock", async (id, s) => {
            lockCalled = true;
            lockId = id;
            lockSession = s;
            return true;
        }),
        replace(Section, "findOne", () => ({ session: async () => null })),
        replace(Section, "findByIdAndUpdate", async () => ({ ...existingSection, name: "Section B" })),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateSection({
            params: { id: sectionId.toHexString() },
            body: { name: "Section B" },
            user: { _id: actorId }
        }, res, () => { });

        assert.equal(res.statusCode, 200);
        assert.equal(lockCalled, true);
        assert.equal(lockId.toString(), sectionId.toString());
        assert.equal(lockSession, session);
    } finally {
        restores.forEach((r) => r());
    }
});

test("section update returns 404 if Section reference lock cannot be acquired", async () => {
    const sectionId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const existingSection = { _id: sectionId, name: "Section A", class: classId, capacity: 40 };

    const session = makeMockSession();
    const restores = [
        replace(Section.db, "startSession", async () => session),
        replace(Section, "findById", () => ({ session: async () => existingSection })),
        replace(Section, "acquireReferenceLock", async () => false),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateSection({
            params: { id: sectionId.toHexString() },
            body: { name: "Section B" },
            user: { _id: actorId }
        }, res, () => { });
        assert.equal(res.statusCode, 404);
        assert.deepEqual(res.body, { message: "Section not found" });
    } finally {
        restores.forEach((r) => r());
    }
});

// ── 4. Parent Class Changes and Student Reference Safety ────────────────────

test("section update rejects changing parent class when students are assigned to the section with 409", async () => {
    const sectionId = new mongoose.Types.ObjectId();
    const oldClassId = new mongoose.Types.ObjectId();
    const newClassId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const existingSection = { _id: sectionId, name: "Section A", class: oldClassId, capacity: 40 };

    const session = makeMockSession();
    const restores = [
        replace(Section.db, "startSession", async () => session),
        replace(Section, "findById", () => ({ session: async () => existingSection })),
        replace(Student, "findOne", () => ({ session: async () => ({ _id: "student-1", section: sectionId }) })),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateSection({
            params: { id: sectionId.toHexString() },
            body: { classId: newClassId.toHexString() },
            user: { _id: actorId }
        }, res, () => { });

        assert.equal(res.statusCode, 409);
        assert.deepEqual(res.body, {
            message: "Cannot move section to another class because students are still assigned to it"
        });
    } finally {
        restores.forEach((r) => r());
    }
});

test("section update returns 404 when target parent class does not exist", async () => {
    const sectionId = new mongoose.Types.ObjectId();
    const oldClassId = new mongoose.Types.ObjectId();
    const newClassId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const existingSection = { _id: sectionId, name: "Section A", class: oldClassId, capacity: 40 };

    const session = makeMockSession();
    const restores = [
        replace(Section.db, "startSession", async () => session),
        replace(Section, "findById", () => ({ session: async () => existingSection })),
        replace(Student, "findOne", () => ({ session: async () => null })),
        replace(Class, "findById", () => ({ session: async () => null })),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateSection({
            params: { id: sectionId.toHexString() },
            body: { classId: newClassId.toHexString() },
            user: { _id: actorId }
        }, res, () => { });

        assert.equal(res.statusCode, 404);
        assert.deepEqual(res.body, { message: "Class not found" });
    } finally {
        restores.forEach((r) => r());
    }
});

test("section update acquires Class locks in sorted order when changing parent class with no assigned students", async () => {
    const sectionId = new mongoose.Types.ObjectId();
    const classA = new mongoose.Types.ObjectId("111111111111111111111111");
    const classB = new mongoose.Types.ObjectId("222222222222222222222222");
    const actorId = new mongoose.Types.ObjectId();
    const existingSection = { _id: sectionId, name: "Section A", class: classB, capacity: 40 };

    const lockedClassIds = [];
    const session = makeMockSession();
    const restores = [
        replace(Section.db, "startSession", async () => session),
        replace(Section, "findById", () => ({
            session: async () => existingSection,
            populate: () => ({ populate: async () => ({ ...existingSection, class: classA }) })
        })),
        replace(Student, "findOne", () => ({ session: async () => null })),
        replace(Class, "findById", (id) => ({
            session: async () => ({ _id: id, name: `Class-${id}` })
        })),
        replace(Class, "acquireReferenceLock", async (id) => {
            lockedClassIds.push(id.toString());
            return true;
        }),
        replace(Section, "acquireReferenceLock", async () => true),
        replace(Section, "findOne", () => ({ session: async () => null })),
        replace(Section, "findByIdAndUpdate", async () => ({ ...existingSection, class: classA })),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateSection({
            params: { id: sectionId.toHexString() },
            body: { classId: classA.toHexString() },
            user: { _id: actorId }
        }, res, () => { });

        assert.equal(res.statusCode, 200);
        // Both classes must be locked in lexicographical order: classA ("1111...") then classB ("2222...")
        assert.deepEqual(lockedClassIds, [classA.toHexString(), classB.toHexString()]);
    } finally {
        restores.forEach((r) => r());
    }
});

// ── 5. Compound Uniqueness Enforced ──────────────────────────────────────────

test("section update returns 409 when target (name, class) duplicates an existing section", async () => {
    const sectionId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const existingSection = { _id: sectionId, name: "Section A", class: classId, capacity: 40 };

    const session = makeMockSession();
    const restores = [
        replace(Section.db, "startSession", async () => session),
        replace(Section, "findById", () => ({ session: async () => existingSection })),
        replace(Section, "acquireReferenceLock", async () => true),
        replace(Section, "findOne", () => ({
            session: async () => ({ _id: "other-section-id", name: "Section B", class: classId })
        })),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateSection({
            params: { id: sectionId.toHexString() },
            body: { name: "Section B" },
            user: { _id: actorId }
        }, res, () => { });

        assert.equal(res.statusCode, 409);
        assert.deepEqual(res.body, { message: "This section already exists in that class" });
    } finally {
        restores.forEach((r) => r());
    }
});

test("section update catches MongoDB duplicate key code 11000 and returns clean 409", async () => {
    const sectionId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const existingSection = { _id: sectionId, name: "Section A", class: classId, capacity: 40 };

    const duplicateError = new Error("E11000 duplicate key error");
    duplicateError.code = 11000;

    const session = makeMockSession();
    const restores = [
        replace(Section.db, "startSession", async () => session),
        replace(Section, "findById", () => ({ session: async () => existingSection })),
        replace(Section, "acquireReferenceLock", async () => true),
        replace(Section, "findOne", () => ({ session: async () => null })),
        replace(Section, "findByIdAndUpdate", async () => { throw duplicateError; }),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateSection({
            params: { id: sectionId.toHexString() },
            body: { name: "Section B" },
            user: { _id: actorId }
        }, res, () => { });

        assert.equal(res.statusCode, 409);
        assert.deepEqual(res.body, { message: "This section already exists in that class" });
    } finally {
        restores.forEach((r) => r());
    }
});

// ── 6. Successful Updates and Audit Recording ────────────────────────────────

test("section update successfully updates name and capacity and writes audit log", async () => {
    const sectionId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const existingSection = { _id: sectionId, name: "Section A", class: classId, capacity: 40 };
    const updatedData = { ...existingSection, name: "Section Alpha", capacity: 50 };

    let auditCreated = null;
    const session = makeMockSession();
    const restores = [
        replace(Section.db, "startSession", async () => session),
        replace(Section, "findById", () => ({
            session: async () => existingSection,
            populate: () => ({ populate: async () => updatedData })
        })),
        replace(Section, "acquireReferenceLock", async () => true),
        replace(Section, "findOne", () => ({ session: async () => null })),
        replace(Student, "countDocuments", () => ({ session: async () => 0 })),
        replace(Section, "findByIdAndUpdate", async () => updatedData),
        replace(AuditLog, "create", async (docs) => {
            auditCreated = docs;
            return docs;
        })
    ];

    try {
        const req = {
            params: { id: sectionId.toHexString() },
            body: { name: "  Section Alpha  ", capacity: 50 },
            user: { _id: actorId }
        };
        const res = makeResponse();
        await updateSection(req, res, () => { });

        assert.equal(res.statusCode, 200);
        assert.equal(res.body.name, "Section Alpha");
        assert.equal(res.body.capacity, 50);
        assert.equal(req.auditRecorded, true);

        assert.ok(auditCreated, "AuditLog.create must be called");
        assert.equal(auditCreated[0].action, "section.update");
        assert.equal(auditCreated[0].targetType, "Section");
        assert.equal(auditCreated[0].targetId.toString(), sectionId.toString());
        assert.equal(auditCreated[0].actor.toString(), actorId.toString());
        assert.equal(auditCreated[0].outcome, "success");
    } finally {
        restores.forEach((r) => r());
    }
});

test("section update preserves existing student relationships when only name or capacity changes", async () => {
    const sectionId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const existingSection = { _id: sectionId, name: "Section A", class: classId, capacity: 40 };
    const updatedData = { ...existingSection, name: "Section A1", capacity: 45 };

    let studentCheckCalled = false;
    const session = makeMockSession();
    const restores = [
        replace(Section.db, "startSession", async () => session),
        replace(Section, "findById", () => ({
            session: async () => existingSection,
            populate: () => ({ populate: async () => updatedData })
        })),
        replace(Section, "acquireReferenceLock", async () => true),
        replace(Section, "findOne", () => ({ session: async () => null })),
        replace(Student, "countDocuments", () => ({ session: async () => 0 })),
        replace(Student, "findOne", () => {
            studentCheckCalled = true;
            return { session: async () => ({ _id: "student-1", section: sectionId }) };
        }),
        replace(Section, "findByIdAndUpdate", async () => updatedData),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateSection({
            params: { id: sectionId.toHexString() },
            body: { name: "Section A1", capacity: 45 },
            user: { _id: actorId }
        }, res, () => { });

        assert.equal(res.statusCode, 200);
        assert.equal(res.body.name, "Section A1");
        assert.equal(res.body.capacity, 45);
        // Student assignment is preserved; assigned students do not block renaming or capacity changes
        assert.equal(studentCheckCalled, false, "Student check is only required when parent class is changed");
    } finally {
        restores.forEach((r) => r());
    }
});

// ── 6b. Section Capacity Invariant Enforcement ───────────────────────────────

test("section update rejects reducing capacity below current enrollment count with 409", async () => {
    const sectionId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const existingSection = { _id: sectionId, name: "Section A", class: classId, capacity: 40 };

    let countQuery = null;
    let countSession = null;
    const session = makeMockSession();
    const restores = [
        replace(Section.db, "startSession", async () => session),
        replace(Section, "findById", () => ({ session: async () => existingSection })),
        replace(Section, "acquireReferenceLock", async () => true),
        replace(Student, "countDocuments", (query) => {
            countQuery = query;
            return {
                session: async (s) => {
                    countSession = s;
                    return 25;
                }
            };
        }),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateSection({
            params: { id: sectionId.toHexString() },
            body: { capacity: 20 },
            user: { _id: actorId }
        }, res, () => { });

        assert.equal(res.statusCode, 409);
        assert.deepEqual(res.body, {
            message: "Cannot reduce section capacity to 20 because 25 students are currently enrolled"
        });
        assert.deepEqual(countQuery, { section: sectionId });
        assert.equal(countSession, session);
    } finally {
        restores.forEach((r) => r());
    }
});

test("section update allows reducing capacity to exactly the current enrollment count", async () => {
    const sectionId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const existingSection = { _id: sectionId, name: "Section A", class: classId, capacity: 40 };
    const updatedData = { ...existingSection, capacity: 25 };

    const session = makeMockSession();
    const restores = [
        replace(Section.db, "startSession", async () => session),
        replace(Section, "findById", () => ({
            session: async () => existingSection,
            populate: () => ({ populate: async () => updatedData })
        })),
        replace(Section, "acquireReferenceLock", async () => true),
        replace(Student, "countDocuments", () => ({
            session: async () => 25
        })),
        replace(Section, "findOne", () => ({ session: async () => null })),
        replace(Section, "findByIdAndUpdate", async () => updatedData),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateSection({
            params: { id: sectionId.toHexString() },
            body: { capacity: 25 },
            user: { _id: actorId }
        }, res, () => { });

        assert.equal(res.statusCode, 200);
        assert.equal(res.body.capacity, 25);
    } finally {
        restores.forEach((r) => r());
    }
});

test("section update allows reducing capacity to a value above current enrollment", async () => {
    const sectionId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const existingSection = { _id: sectionId, name: "Section A", class: classId, capacity: 40 };
    const updatedData = { ...existingSection, capacity: 30 };

    const session = makeMockSession();
    const restores = [
        replace(Section.db, "startSession", async () => session),
        replace(Section, "findById", () => ({
            session: async () => existingSection,
            populate: () => ({ populate: async () => updatedData })
        })),
        replace(Section, "acquireReferenceLock", async () => true),
        replace(Student, "countDocuments", () => ({
            session: async () => 20
        })),
        replace(Section, "findOne", () => ({ session: async () => null })),
        replace(Section, "findByIdAndUpdate", async () => updatedData),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateSection({
            params: { id: sectionId.toHexString() },
            body: { capacity: 30 },
            user: { _id: actorId }
        }, res, () => { });

        assert.equal(res.statusCode, 200);
        assert.equal(res.body.capacity, 30);
    } finally {
        restores.forEach((r) => r());
    }
});

test("section update allows increasing capacity", async () => {
    const sectionId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const existingSection = { _id: sectionId, name: "Section A", class: classId, capacity: 40 };
    const updatedData = { ...existingSection, capacity: 60 };

    const session = makeMockSession();
    const restores = [
        replace(Section.db, "startSession", async () => session),
        replace(Section, "findById", () => ({
            session: async () => existingSection,
            populate: () => ({ populate: async () => updatedData })
        })),
        replace(Section, "acquireReferenceLock", async () => true),
        replace(Student, "countDocuments", () => ({
            session: async () => 35
        })),
        replace(Section, "findOne", () => ({ session: async () => null })),
        replace(Section, "findByIdAndUpdate", async () => updatedData),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateSection({
            params: { id: sectionId.toHexString() },
            body: { capacity: 60 },
            user: { _id: actorId }
        }, res, () => { });

        assert.equal(res.statusCode, 200);
        assert.equal(res.body.capacity, 60);
    } finally {
        restores.forEach((r) => r());
    }
});

test("section update verifies lock is acquired before enrollment count check and session is used", async () => {
    const sectionId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const existingSection = { _id: sectionId, name: "Section A", class: classId, capacity: 40 };

    const executionOrder = [];
    let passedSession = null;
    const session = makeMockSession();
    const restores = [
        replace(Section.db, "startSession", async () => session),
        replace(Section, "findById", () => ({ session: async () => existingSection })),
        replace(Section, "acquireReferenceLock", async () => {
            executionOrder.push("lock");
            return true;
        }),
        replace(Student, "countDocuments", (query) => {
            assert.deepEqual(query, { section: sectionId });
            return {
                session: async (s) => {
                    passedSession = s;
                    executionOrder.push("count");
                    return 30;
                }
            };
        }),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateSection({
            params: { id: sectionId.toHexString() },
            body: { capacity: 15 },
            user: { _id: actorId }
        }, res, () => { });

        assert.equal(res.statusCode, 409);
        assert.deepEqual(executionOrder, ["lock", "count"]);
        assert.equal(passedSession, session);
    } finally {
        restores.forEach((r) => r());
    }
});

// ── 7. Transaction Error Conventions ────────────────────────────────────────

test("section update returns 503 when transaction is unsupported (replica set required)", async () => {
    const sectionId = new mongoose.Types.ObjectId().toHexString();
    const actorId = new mongoose.Types.ObjectId();
    const unsupportedError = new Error("Transaction numbers are only allowed on a replica set");
    unsupportedError.codeName = "IllegalOperation";

    const session = makeMockSession();
    const restores = [
        replace(Section.db, "startSession", async () => session),
        replace(Section, "findById", () => ({ session: async () => { throw unsupportedError; } })),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateSection({
            params: { id: sectionId },
            body: { name: "Section B" },
            user: { _id: actorId }
        }, res, () => { });

        assert.equal(res.statusCode, 503);
        assert.deepEqual(res.body, {
            message: "Updating a section safely requires MongoDB transaction support (a replica set)."
        });
    } finally {
        restores.forEach((r) => r());
    }
});

test("section update returns 409 on transient transaction conflict", async () => {
    const sectionId = new mongoose.Types.ObjectId().toHexString();
    const actorId = new mongoose.Types.ObjectId();
    const conflictError = new Error("Write conflict");
    conflictError.code = 112;
    conflictError.codeName = "WriteConflict";

    const session = makeMockSession();
    const restores = [
        replace(Section.db, "startSession", async () => session),
        replace(Section, "findById", () => ({ session: async () => { throw conflictError; } })),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateSection({
            params: { id: sectionId },
            body: { name: "Section B" },
            user: { _id: actorId }
        }, res, () => { });

        assert.equal(res.statusCode, 409);
        assert.deepEqual(res.body, {
            message: "The section changed during update. Please retry the request."
        });
    } finally {
        restores.forEach((r) => r());
    }
});

test("section update returns 503 when commit outcome is uncertain", async () => {
    const sectionId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const existingSection = { _id: sectionId, name: "Section A", class: classId, capacity: 40 };

    const uncertainError = new Error("Commit timeout");
    uncertainError.codeName = "MaxTimeMSExpired";

    const session = {
        startTransaction() { },
        async abortTransaction() { },
        async commitTransaction() { throw uncertainError; },
        async endSession() { }
    };

    const restores = [
        replace(Section.db, "startSession", async () => session),
        replace(Section, "findById", () => ({ session: async () => existingSection })),
        replace(Section, "acquireReferenceLock", async () => true),
        replace(Section, "findOne", () => ({ session: async () => null })),
        replace(Section, "findByIdAndUpdate", async () => existingSection),
        replace(AuditLog, "create", async (docs) => docs)
    ];

    try {
        const res = makeResponse();
        await updateSection({
            params: { id: sectionId.toHexString() },
            body: { name: "Section B" },
            user: { _id: actorId }
        }, res, () => { });

        assert.equal(res.statusCode, 503);
        assert.deepEqual(res.body, {
            message: "Section update outcome could not be confirmed. Check the record before retrying."
        });
    } finally {
        restores.forEach((r) => r());
    }
});

// ── 8. Database-Free Verification ───────────────────────────────────────────

test("section update tests remain database-free", () => {
    assert.equal(mongoose.connection.readyState, 0);
});
