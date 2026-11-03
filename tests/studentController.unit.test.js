const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const studentModel = require("../models/student");
const { getStudentById } = require("../controllers/studentController");
const { createStudentVerificationController } = require("../controllers/studentVerificationController");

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

const loadPermissionMiddlewareWithMockReadiness = () => {
    const readinessPath = require.resolve("../services/securityReadiness");
    const mwPath = require.resolve("../middleware/permissionMiddleware");

    const originalReadiness = require(readinessPath);
    const originalFn = originalReadiness.isSecurityAuthorizationReady;

    delete require.cache[mwPath];
    originalReadiness.isSecurityAuthorizationReady = () => true;

    const mw = require(mwPath);

    const restore = () => {
        originalReadiness.isSecurityAuthorizationReady = originalFn;
        delete require.cache[mwPath];
    };

    return { mw, restore };
};

test("getStudentById rejects missing ID with HTTP 400", async () => {
    const cases = [
        ["empty params object", { params: {} }],
        ["undefined params", { params: undefined }],
        ["explicit undefined ID", { params: { id: undefined } }],
        ["null ID", { params: { id: null } }]
    ];

    for (const [label, req] of cases) {
        const res = makeResponse();
        let nextCalled = false;
        await getStudentById({ ...req, user: { _id: new mongoose.Types.ObjectId() } }, res, () => { nextCalled = true; });
        assert.equal(res.statusCode, 400, `${label} must return 400`);
        assert.deepEqual(res.body, { message: "Invalid student ID" }, `${label} message mismatch`);
        assert.equal(nextCalled, false, `${label} must not forward to next`);
    }
});

test("getStudentById rejects literal string 'undefined' with HTTP 400", async () => {
    const req = {
        params: { id: "undefined" },
        user: { _id: new mongoose.Types.ObjectId() }
    };
    const res = makeResponse();
    let nextCalled = false;
    await getStudentById(req, res, () => { nextCalled = true; });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { message: "Invalid student ID" });
    assert.equal(nextCalled, false);
});

test("getStudentById rejects a malformed short ID with HTTP 400", async () => {
    const shortIds = ["123", "507f1f77bcf8", "short-id", "a".repeat(23)];
    for (const id of shortIds) {
        const req = {
            params: { id },
            user: { _id: new mongoose.Types.ObjectId() }
        };
        const res = makeResponse();
        let nextCalled = false;
        await getStudentById(req, res, () => { nextCalled = true; });
        assert.equal(res.statusCode, 400, `ID ${id} must return 400`);
        assert.deepEqual(res.body, { message: "Invalid student ID" });
        assert.equal(nextCalled, false);
    }
});

test("getStudentById rejects a 24-character non-hexadecimal ID with HTTP 400", async () => {
    const invalidHexIds = [
        "507f1f77bcf86cd79943901z",
        "g".repeat(24),
        "507f1f77bcf86cd79943901!",
        "507f1f77bcf86cd79943901 ",
        " 507f1f77bcf86cd79943901"
    ];
    for (const id of invalidHexIds) {
        const req = {
            params: { id },
            user: { _id: new mongoose.Types.ObjectId() }
        };
        const res = makeResponse();
        let nextCalled = false;
        await getStudentById(req, res, () => { nextCalled = true; });
        assert.equal(res.statusCode, 400, `ID ${id} must return 400`);
        assert.deepEqual(res.body, { message: "Invalid student ID" });
        assert.equal(nextCalled, false);
    }
});

test("getStudentById accepts a valid 24-character hexadecimal ID and queries database", async () => {
    const validId = "507f1f77bcf86cd799439011";
    const userId = new mongoose.Types.ObjectId();
    const fakeStudent = {
        _id: validId,
        name: "Ada Lovelace",
        department: "Computer Science",
        year: 2
    };

    let capturedFilter;
    let populateCalls = [];
    const query = {
        populate(field, projection) {
            populateCalls.push({ field, projection });
            return query;
        },
        then(resolve) {
            return Promise.resolve(fakeStudent).then(resolve);
        }
    };

    const restore = replace(studentModel, "findOne", (filter) => {
        capturedFilter = filter;
        return query;
    });

    try {
        // Test found student (any-read)
        const reqAny = {
            params: { id: validId },
            user: { _id: userId },
            requiredPermission: "students:read:any"
        };
        const resAny = makeResponse();
        await getStudentById(reqAny, resAny);

        assert.equal(resAny.statusCode, 200);
        assert.deepEqual(resAny.body, fakeStudent);
        assert.deepEqual(capturedFilter, { _id: validId });
        assert.deepEqual(populateCalls, [
            { field: "class", projection: "name" },
            { field: "section", projection: "name capacity" }
        ]);

        // Test own-read filter
        populateCalls = [];
        const reqOwn = {
            params: { id: validId },
            user: { _id: userId },
            requiredPermission: "students:read:own"
        };
        const resOwn = makeResponse();
        await getStudentById(reqOwn, resOwn);
        assert.equal(resOwn.statusCode, 200);
        assert.equal(capturedFilter._id, validId);
        assert.equal(String(capturedFilter.linkedUser), String(userId));
        assert.deepEqual(capturedFilter.identityVerifiedAt, { $type: "date" });
        assert.deepEqual(capturedFilter.identityVerifiedBy, { $type: "objectId" });
    } finally {
        restore();
    }
});

test("getStudentById returns HTTP 404 when student is not found", async () => {
    const validId = "507f1f77bcf86cd799439012";
    const query = {
        populate() { return query; },
        then(resolve) { return Promise.resolve(null).then(resolve); }
    };
    const restore = replace(studentModel, "findOne", () => query);

    try {
        const req = {
            params: { id: validId },
            user: { _id: new mongoose.Types.ObjectId() },
            requiredPermission: "students:read:any"
        };
        const res = makeResponse();
        await getStudentById(req, res);
        assert.equal(res.statusCode, 404);
        assert.deepEqual(res.body, { message: "Student not found" });
    } finally {
        restore();
    }
});

test("getStudentById forwards database errors to next()", async () => {
    const validId = "507f1f77bcf86cd799439013";
    const dbError = new Error("Database query failed");
    const restore = replace(studentModel, "findOne", () => {
        throw dbError;
    });

    try {
        const req = {
            params: { id: validId },
            user: { _id: new mongoose.Types.ObjectId() },
            requiredPermission: "students:read:any"
        };
        const res = makeResponse();
        let forwardedError;
        await getStudentById(req, res, (err) => { forwardedError = err; });
        assert.equal(forwardedError, dbError);
    } finally {
        restore();
    }
});

test("authorization boundary: verified Student A cannot read Student B's record (HTTP 404)", async () => {
    const studentBId = new mongoose.Types.ObjectId().toHexString();
    const userAId = new mongoose.Types.ObjectId();
    const userBId = new mongoose.Types.ObjectId();
    const adminId = new mongoose.Types.ObjectId();

    const studentBRecord = {
        _id: studentBId,
        name: "Student B",
        linkedUser: userBId,
        identityVerifiedAt: new Date("2026-10-01"),
        identityVerifiedBy: adminId
    };

    let queryFilter;
    const query = {
        populate() { return query; },
        then(resolve) {
            if (queryFilter._id === studentBId && String(queryFilter.linkedUser) === String(studentBRecord.linkedUser)) {
                return Promise.resolve(studentBRecord).then(resolve);
            }
            return Promise.resolve(null).then(resolve);
        }
    };

    const restore = replace(studentModel, "findOne", (filter) => {
        queryFilter = filter;
        return query;
    });

    try {
        const req = {
            params: { id: studentBId },
            user: { _id: userAId },
            requiredPermission: "students:read:own"
        };
        const res = makeResponse();
        await getStudentById(req, res);

        assert.equal(res.statusCode, 404);
        assert.deepEqual(res.body, { message: "Student not found" });
        assert.equal(queryFilter._id, studentBId);
        assert.equal(String(queryFilter.linkedUser), String(userAId));
    } finally {
        restore();
    }
});

test("authorization boundary: authorized access to the correct student's own record succeeds (HTTP 200)", async () => {
    const studentAId = new mongoose.Types.ObjectId().toHexString();
    const userAId = new mongoose.Types.ObjectId();
    const adminId = new mongoose.Types.ObjectId();

    const studentARecord = {
        _id: studentAId,
        name: "Student A",
        linkedUser: userAId,
        identityVerifiedAt: new Date("2026-10-01"),
        identityVerifiedBy: adminId,
        class: { _id: "class-1", name: "CS101" },
        section: { _id: "sec-1", name: "A", capacity: 30 }
    };

    let queryFilter;
    const query = {
        populate() { return query; },
        then(resolve) {
            if (queryFilter._id === studentAId && String(queryFilter.linkedUser) === String(userAId)) {
                return Promise.resolve(studentARecord).then(resolve);
            }
            return Promise.resolve(null).then(resolve);
        }
    };

    const restore = replace(studentModel, "findOne", (filter) => {
        queryFilter = filter;
        return query;
    });

    try {
        const req = {
            params: { id: studentAId },
            user: { _id: userAId },
            requiredPermission: "students:read:own"
        };
        const res = makeResponse();
        await getStudentById(req, res);

        assert.equal(res.statusCode, 200);
        assert.deepEqual(res.body, studentARecord);
        assert.equal(queryFilter._id, studentAId);
        assert.equal(String(queryFilter.linkedUser), String(userAId));
    } finally {
        restore();
    }
});

test("authorization boundary: unverified student is denied record access by requireAnyPermission (HTTP 403)", async () => {
    const unverifiedUserId = new mongoose.Types.ObjectId();
    const { mw, restore } = loadPermissionMiddlewareWithMockReadiness();

    const restoreHasPerm = replace(mw.permissionService, "hasPermission", async () => false);

    try {
        const middleware = mw.requireAnyPermission(["students:read:any", "students:read:own"]);
        const req = {
            user: { _id: unverifiedUserId },
            params: { id: new mongoose.Types.ObjectId().toHexString() }
        };
        const res = makeResponse();
        let nextCalled = false;

        await middleware(req, res, () => { nextCalled = true; });

        assert.equal(res.statusCode, 403);
        assert.deepEqual(res.body, { message: "Access denied" });
        assert.equal(nextCalled, false);
    } finally {
        restoreHasPerm();
        restore();
    }
});

test("authorization boundary: chained pipeline enforces 403 for unverified, 404 for cross-student read, and 200 for admin read", async () => {
    const studentAId = new mongoose.Types.ObjectId().toHexString();
    const studentBId = new mongoose.Types.ObjectId().toHexString();
    const userAId = new mongoose.Types.ObjectId();
    const userUnverifiedId = new mongoose.Types.ObjectId();
    const userAdminId = new mongoose.Types.ObjectId();

    const { mw, restore } = loadPermissionMiddlewareWithMockReadiness();
    const restoreHasPerm = replace(mw.permissionService, "hasPermission", async (userId, perm) => {
        if (String(userId) === String(userAId) && perm === "students:read:own") return true;
        if (String(userId) === String(userAdminId)) {
            return perm === "students:read:any" || perm === "students:read:own";
        }
        return false;
    });

    const restoreFind = replace(studentModel, "findOne", (filter) => {
        const query = {
            populate() { return query; },
            then(resolve) {
                if (filter._id === studentAId) {
                    if (!filter.linkedUser || String(filter.linkedUser) === String(userAId)) {
                        return Promise.resolve({ _id: studentAId, name: "Student A" }).then(resolve);
                    }
                }
                if (filter._id === studentBId) {
                    if (!filter.linkedUser) {
                        return Promise.resolve({ _id: studentBId, name: "Student B" }).then(resolve);
                    }
                }
                return Promise.resolve(null).then(resolve);
            }
        };
        return query;
    });

    try {
        const middleware = mw.requireAnyPermission(["students:read:any", "students:read:own"]);

        // Case 1: Unverified student requesting student record -> Stopped at 403 by middleware
        const reqUnverified = {
            user: { _id: userUnverifiedId },
            params: { id: studentAId }
        };
        const resUnverified = makeResponse();
        let controllerReached = false;
        await middleware(reqUnverified, resUnverified, async () => {
            controllerReached = true;
            await getStudentById(reqUnverified, resUnverified);
        });
        assert.equal(resUnverified.statusCode, 403);
        assert.deepEqual(resUnverified.body, { message: "Access denied" });
        assert.equal(controllerReached, false);

        // Case 2: Verified Student A requesting Student B's record -> Selects students:read:own, returns 404
        const reqCross = {
            user: { _id: userAId },
            params: { id: studentBId }
        };
        const resCross = makeResponse();
        controllerReached = false;
        await middleware(reqCross, resCross, async () => {
            controllerReached = true;
            await getStudentById(reqCross, resCross);
        });
        assert.equal(controllerReached, true);
        assert.equal(reqCross.requiredPermission, "students:read:own");
        assert.equal(resCross.statusCode, 404);
        assert.deepEqual(resCross.body, { message: "Student not found" });

        // Case 3: Verified Student A requesting their own record -> Selects students:read:own, returns 200
        const reqOwn = {
            user: { _id: userAId },
            params: { id: studentAId }
        };
        const resOwn = makeResponse();
        controllerReached = false;
        await middleware(reqOwn, resOwn, async () => {
            controllerReached = true;
            await getStudentById(reqOwn, resOwn);
        });
        assert.equal(controllerReached, true);
        assert.equal(reqOwn.requiredPermission, "students:read:own");
        assert.equal(resOwn.statusCode, 200);
        assert.deepEqual(resOwn.body, { _id: studentAId, name: "Student A" });

        // Case 4: Administrator holding both permissions requesting another student's record
        // -> Prioritizes students:read:any, controller reached without own-record filter, returns 200
        const reqAdmin = {
            user: { _id: userAdminId },
            params: { id: studentBId }
        };
        const resAdmin = makeResponse();
        controllerReached = false;
        await middleware(reqAdmin, resAdmin, async () => {
            controllerReached = true;
            await getStudentById(reqAdmin, resAdmin);
        });
        assert.equal(controllerReached, true);
        assert.equal(reqAdmin.requiredPermission, "students:read:any");
        assert.equal(resAdmin.statusCode, 200);
        assert.deepEqual(resAdmin.body, { _id: studentBId, name: "Student B" });
    } finally {
        restoreHasPerm();
        restore();
        restoreFind();
    }
});

test("authorization boundary: non-admin user cannot access verification challenge endpoint (HTTP 403)", async () => {
    const studentUserId = new mongoose.Types.ObjectId();
    const targetStudentId = new mongoose.Types.ObjectId().toHexString();
    const targetUserId = new mongoose.Types.ObjectId().toHexString();

    const forbiddenError = Object.assign(
        new Error("Only authorized administrators may issue verification challenges"),
        { statusCode: 403, code: "ISSUER_UNAUTHORIZED", expose: true }
    );

    const mockVerificationService = {
        issueVerificationChallenge: async ({ actorId }) => {
            if (String(actorId) === String(studentUserId)) {
                throw forbiddenError;
            }
            return { challengeId: "chal-uuid", expiresAt: new Date() };
        }
    };

    const controller = createStudentVerificationController({ verificationService: mockVerificationService });

    const req = {
        user: { _id: studentUserId },
        params: { id: targetStudentId },
        body: { intendedUser: targetUserId }
    };
    const res = makeResponse();
    let nextCalled = false;

    await controller.issueChallenge(req, res, () => { nextCalled = true; });

    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.body, { message: "Only authorized administrators may issue verification challenges" });
    assert.equal(nextCalled, false);
});
