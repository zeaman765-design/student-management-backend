"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const { createStudentVerificationController } = require("../controllers/studentVerificationController");
const protect = require("../middleware/authMiddleware");
const studentRoute = require("../routes/studentRoute");
const { PERMISSIONS, ROLE_PERMISSION_KEYS } = require("../services/permissionMatrix");

const objectId = () => new mongoose.Types.ObjectId();

const mockResponse = () => {
    const res = {
        statusCode: 200,
        body: undefined,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(data) {
            this.body = data;
            return this;
        }
    };
    return res;
};

const makeServiceStub = ({
    issueResult,
    issueError,
    verifyResult,
    verifyError
} = {}) => {
    const state = {
        issueCalls: [],
        verifyCalls: []
    };

    const service = {
        issueVerificationChallenge: async (params) => {
            state.issueCalls.push(params);
            if (issueError) throw issueError;
            return issueResult || {
                challengeId: "test-challenge-uuid",
                expiresAt: new Date(Date.now() + 15 * 60 * 1000)
            };
        },
        verifyStudentChallenge: async (params) => {
            state.verifyCalls.push(params);
            if (verifyError) throw verifyError;
            return verifyResult || {
                verified: true,
                studentId: String(objectId()),
                linkedUser: String(params.claimantUserId),
                verifiedAt: new Date()
            };
        }
    };

    return { service, state };
};

test("verify test environment is database-free", () => {
    assert.equal(mongoose.connection.readyState, 0, "Tests must remain database-free");
});

test("the global permission matrix remains completely unchanged", () => {
    assert.equal(PERMISSIONS.some((p) => /verif/i.test(p.key)), false);
    assert.equal(Object.values(ROLE_PERMISSION_KEYS).flat().some((key) => /verif/i.test(key)), false);
});

test("the student router registers verification endpoints behind protect and without requirePermission", () => {
    const challengeLayer = studentRoute.stack.find((layer) =>
        layer.route && layer.route.path === "/:id/verification/challenge"
    );
    assert.ok(challengeLayer, "POST /:id/verification/challenge must be registered");
    assert.equal(challengeLayer.route.methods.post, true);

    const challengeHandlers = challengeLayer.route.stack.map((s) => s.handle);
    assert.ok(challengeHandlers.includes(protect), "Challenge route must use protect middleware");
    assert.equal(challengeHandlers.some((h) => h.name === "adminOnly"), false);
    // Attributed with granular permission key for security auditing
    assert.equal(challengeHandlers.some((h) => h.permissionKey === "student_verifications:create"), true);

    const verifyLayer = studentRoute.stack.find((layer) =>
        layer.route && layer.route.path === "/verification/verify"
    );
    assert.ok(verifyLayer, "POST /verification/verify must be registered");
    assert.equal(verifyLayer.route.methods.post, true);

    const verifyHandlers = verifyLayer.route.stack.map((s) => s.handle);
    assert.ok(verifyHandlers.includes(protect), "Verify route must use protect middleware");
    assert.equal(verifyHandlers.some((h) => h.name === "adminOnly"), false);
    assert.equal(verifyHandlers.some((h) => h.permissionKey === "student_verifications:verify"), true);
});

test("issuance endpoint rejects unauthenticated requests", async () => {
    const { service } = makeServiceStub();
    const controller = createStudentVerificationController({ verificationService: service });
    const res = mockResponse();

    await controller.issueChallenge({}, res);

    assert.equal(res.statusCode, 401);
    assert.equal(res.body.message, "Authentication required");
});

test("issuance endpoint validates student ID and intended user ID strictly", async () => {
    const { service, state } = makeServiceStub();
    const controller = createStudentVerificationController({ verificationService: service });

    // Invalid student ID
    const res1 = mockResponse();
    await controller.issueChallenge({
        user: { _id: objectId() },
        params: { id: "not-an-objectid" },
        body: { intendedUser: objectId() }
    }, res1);

    assert.equal(res1.statusCode, 400);
    assert.equal(res1.body.message, "A valid student ID is required");
    assert.equal(state.issueCalls.length, 0);

    // Missing/invalid intended user ID
    const res2 = mockResponse();
    await controller.issueChallenge({
        user: { _id: objectId() },
        params: { id: objectId() },
        body: { intendedUser: "invalid-user-id" }
    }, res2);

    assert.equal(res2.statusCode, 400);
    assert.equal(res2.body.message, "A valid intended user ID is required");
    assert.equal(state.issueCalls.length, 0);
});

test("issuance endpoint derives actor from req.user and ignores body-supplied actor or email claims", async () => {
    const { service, state } = makeServiceStub();
    const controller = createStudentVerificationController({ verificationService: service });
    const res = mockResponse();

    const authenticatedAdminId = objectId();
    const targetStudentId = objectId();
    const targetUserId = objectId();

    const spoofedActorId = objectId();
    const spoofedEmail = "attacker@evil.com";

    await controller.issueChallenge({
        user: { _id: authenticatedAdminId },
        params: { id: targetStudentId },
        body: {
            intendedUser: targetUserId,
            actorId: spoofedActorId,
            destinationEmail: spoofedEmail,
            email: spoofedEmail,
            role: "system_admin"
        }
    }, res);

    assert.equal(res.statusCode, 201);
    assert.equal(res.body.message, "Verification challenge issued successfully");
    assert.ok(res.body.challengeId);
    assert.ok(res.body.expiresAt);

    // Verify secrets are NOT in response
    assert.equal(res.body.code, undefined);
    assert.equal(res.body.verificationCode, undefined);
    assert.equal(res.body.codeDigest, undefined);

    // Verify service delegation parameters
    assert.equal(state.issueCalls.length, 1);
    const call = state.issueCalls[0];
    assert.equal(String(call.actorId), String(authenticatedAdminId), "Actor ID must come from req.user._id");
    assert.notEqual(String(call.actorId), String(spoofedActorId), "Spoofed actor ID in body must be ignored");
    assert.equal(String(call.studentId), String(targetStudentId));
    assert.equal(String(call.intendedUserId), String(targetUserId));
    assert.equal(call.destinationEmail, undefined, "Arbitrary destination email must not be passed to service");
});

test("verification endpoint rejects unauthenticated requests", async () => {
    const { service } = makeServiceStub();
    const controller = createStudentVerificationController({ verificationService: service });
    const res = mockResponse();

    await controller.verifyChallenge({}, res);

    assert.equal(res.statusCode, 401);
    assert.equal(res.body.message, "Authentication required");
});

test("verification endpoint validates challengeId and code format strictly", async () => {
    const { service, state } = makeServiceStub();
    const controller = createStudentVerificationController({ verificationService: service });

    // Missing challengeId
    const res1 = mockResponse();
    await controller.verifyChallenge({
        user: { _id: objectId() },
        body: { code: "a".repeat(43) }
    }, res1);

    assert.equal(res1.statusCode, 400);
    assert.equal(res1.body.message, "A valid challenge ID is required");
    assert.equal(state.verifyCalls.length, 0);

    // Invalid code length
    const res2 = mockResponse();
    await controller.verifyChallenge({
        user: { _id: objectId() },
        body: { challengeId: "valid-challenge-id", code: "short-code" }
    }, res2);

    assert.equal(res2.statusCode, 400);
    assert.equal(res2.body.message, "Verification code format is invalid");
    assert.equal(state.verifyCalls.length, 0);
});

test("verification endpoint derives claimant exclusively from req.user and ignores body-supplied claimant", async () => {
    const { service, state } = makeServiceStub();
    const controller = createStudentVerificationController({ verificationService: service });
    const res = mockResponse();

    const authenticatedUserId = objectId();
    const spoofedClaimantId = objectId();
    const validCode = "a".repeat(43);

    await controller.verifyChallenge({
        user: { _id: authenticatedUserId },
        body: {
            challengeId: "valid-challenge-id",
            code: validCode,
            claimantUserId: spoofedClaimantId,
            userId: spoofedClaimantId,
            role: "admin"
        }
    }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.message, "Identity verified successfully. Student record is now linked.");
    assert.ok(res.body.studentId);
    assert.equal(String(res.body.linkedUser), String(authenticatedUserId));

    // Verify service delegation parameters
    assert.equal(state.verifyCalls.length, 1);
    const call = state.verifyCalls[0];
    assert.equal(String(call.claimantUserId), String(authenticatedUserId), "Claimant ID must come from req.user._id");
    assert.notEqual(String(call.claimantUserId), String(spoofedClaimantId), "Spoofed claimant ID must be ignored");
    assert.equal(call.challengeId, "valid-challenge-id");
    assert.equal(call.code, validCode);
});

test("controller maps domain service errors with exact status codes and safe messages", async () => {
    const errorCases = [
        { status: 403, code: "ISSUER_UNAUTHORIZED", message: "Only authorized administrators may issue verification challenges" },
        { status: 403, code: "CLAIMANT_MISMATCH", message: "This verification challenge is bound to another user account" },
        { status: 404, code: "STUDENT_NOT_FOUND", message: "Student not found" },
        { status: 409, code: "STUDENT_ALREADY_VERIFIED", message: "This student identity record has already been verified" },
        { status: 410, code: "CHALLENGE_EXPIRED", message: "This verification challenge has expired. Please contact an administrator." },
        { status: 429, code: "COOLDOWN_ACTIVE", message: "Cannot issue a new verification challenge while cooldown is active. Cooldown expires in 20 minute(s)." },
        { status: 429, code: "MAX_ATTEMPTS_EXCEEDED", message: "Incorrect code. Maximum attempts reached. Verification locked for 30 minutes." },
        { status: 503, code: "SERVICE_UNAVAILABLE", message: "Student verification service is not ready" }
    ];

    for (const ec of errorCases) {
        const error = Object.assign(new Error(ec.message), { statusCode: ec.status, code: ec.code, expose: true });
        const { service } = makeServiceStub({ issueError: error, verifyError: error });
        const controller = createStudentVerificationController({ verificationService: service });

        const resIssue = mockResponse();
        await controller.issueChallenge({
            user: { _id: objectId() },
            params: { id: objectId() },
            body: { intendedUser: objectId() }
        }, resIssue);
        assert.equal(resIssue.statusCode, ec.status, `Expected ${ec.status} for ${ec.code}`);
        assert.equal(resIssue.body.message, ec.message);

        const resVerify = mockResponse();
        await controller.verifyChallenge({
            user: { _id: objectId() },
            body: { challengeId: "chal-1", code: "a".repeat(43) }
        }, resVerify);
        assert.equal(resVerify.statusCode, ec.status, `Expected ${ec.status} for ${ec.code}`);
        assert.equal(resVerify.body.message, ec.message);
    }
});
