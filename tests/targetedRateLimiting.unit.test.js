"use strict";

const assert = require("node:assert/strict");
const http = require("node:http");
const { test, afterEach } = require("node:test");
const express = require("express");

const {
    authlimiter,
    verificationChallengeLimiter,
    verificationVerifyLimiter,
    fileUploadLimiter
} = require("../middleware/ratelimiterMiddlware");
const studentRoute = require("../routes/studentRoute");
const userRoute = require("../routes/userRoute");
const protect = require("../middleware/authMiddleware");
const { app } = require("../index");

// Clean up rate-limit counters for local IP after tests
const resetLocalLimits = async () => {
    await Promise.all([
        verificationChallengeLimiter.resetKey("127.0.0.1"),
        verificationChallengeLimiter.resetKey("::ffff:127.0.0.1"),
        verificationVerifyLimiter.resetKey("127.0.0.1"),
        verificationVerifyLimiter.resetKey("::ffff:127.0.0.1"),
        fileUploadLimiter.resetKey("127.0.0.1"),
        fileUploadLimiter.resetKey("::ffff:127.0.0.1")
    ]);
};

test("Targeted rate limiters are correctly configured and attached to routes", () => {
    // 1. Verification Challenge route
    const challengeLayer = studentRoute.stack.find((l) => l.route?.path === "/:id/verification/challenge");
    assert.ok(challengeLayer, "Challenge route must exist");
    const challengeHandlers = challengeLayer.route.stack.map((s) => s.handle);
    assert.equal(challengeHandlers[0], protect, "protect must be first handler on challenge route");
    assert.equal(challengeHandlers[1], verificationChallengeLimiter, "verificationChallengeLimiter must follow protect");

    // 2. Verification Verify route
    const verifyLayer = studentRoute.stack.find((l) => l.route?.path === "/verification/verify");
    assert.ok(verifyLayer, "Verify route must exist");
    const verifyHandlers = verifyLayer.route.stack.map((s) => s.handle);
    assert.equal(verifyHandlers[0], protect, "protect must be first handler on verify route");
    assert.equal(verifyHandlers[1], verificationVerifyLimiter, "verificationVerifyLimiter must follow protect");

    // 3. User Upload route
    const uploadLayer = userRoute.stack.find((l) => l.route?.path === "/upload");
    assert.ok(uploadLayer, "Upload route must exist");
    const uploadHandlers = uploadLayer.route.stack.map((s) => s.handle);
    assert.equal(uploadHandlers[0], protect, "protect must be first handler on upload route");
    assert.equal(uploadHandlers[1].permissionKey, "files:upload:manage", "permission check must precede rate limiter");
    assert.equal(uploadHandlers[2], fileUploadLimiter, "fileUploadLimiter must precede file staging");
    assert.equal(uploadHandlers[3].name, "preparePrivateStaging", "staging must follow rate limiter");
    assert.equal(uploadHandlers[4].name, "receiveSingleUpload", "Multer must follow staging");
});

test("Verification challenge limiter allows 10 requests and returns HTTP 429 on the 11th", async () => {
    await resetLocalLimits();
    const testApp = express();
    testApp.post("/test-challenge", verificationChallengeLimiter, (req, res) => res.json({ ok: true }));

    const server = http.createServer(testApp);
    await new Promise((resolve) => server.listen(0, resolve));

    try {
        const port = server.address().port;
        const url = `http://127.0.0.1:${port}/test-challenge`;

        // First 10 requests must succeed
        for (let i = 1; i <= 10; i++) {
            const res = await fetch(url, { method: "POST" });
            assert.equal(res.status, 200, `Request ${i} should succeed with 200`);
            const data = await res.json();
            assert.equal(data.ok, true);
        }

        // 11th request must be rejected with 429
        const blockedRes = await fetch(url, { method: "POST" });
        assert.equal(blockedRes.status, 429, "11th request must be rate limited with 429");
        const body = await blockedRes.json();
        assert.equal(body.message, "Too many verification challenge requests. Please try again later.");
    } finally {
        await new Promise((resolve) => server.close(resolve));
        await resetLocalLimits();
    }
});

test("Verification redemption limiter allows 15 requests and returns HTTP 429 on the 16th", async () => {
    await resetLocalLimits();
    const testApp = express();
    testApp.post("/test-verify", verificationVerifyLimiter, (req, res) => res.json({ ok: true }));

    const server = http.createServer(testApp);
    await new Promise((resolve) => server.listen(0, resolve));

    try {
        const port = server.address().port;
        const url = `http://127.0.0.1:${port}/test-verify`;

        // First 15 requests must succeed
        for (let i = 1; i <= 15; i++) {
            const res = await fetch(url, { method: "POST" });
            assert.equal(res.status, 200, `Request ${i} should succeed with 200`);
            const data = await res.json();
            assert.equal(data.ok, true);
        }

        // 16th request must be rejected with 429
        const blockedRes = await fetch(url, { method: "POST" });
        assert.equal(blockedRes.status, 429, "16th request must be rate limited with 429");
        const body = await blockedRes.json();
        assert.equal(body.message, "Too many verification attempts. Please try again later.");
    } finally {
        await new Promise((resolve) => server.close(resolve));
        await resetLocalLimits();
    }
});

test("File upload limiter allows 10 requests and returns HTTP 429 on the 11th", async () => {
    await resetLocalLimits();
    const testApp = express();
    testApp.post("/test-upload", fileUploadLimiter, (req, res) => res.json({ ok: true }));

    const server = http.createServer(testApp);
    await new Promise((resolve) => server.listen(0, resolve));

    try {
        const port = server.address().port;
        const url = `http://127.0.0.1:${port}/test-upload`;

        // First 10 requests must succeed
        for (let i = 1; i <= 10; i++) {
            const res = await fetch(url, { method: "POST" });
            assert.equal(res.status, 200, `Request ${i} should succeed with 200`);
            const data = await res.json();
            assert.equal(data.ok, true);
        }

        // 11th request must be rejected with 429
        const blockedRes = await fetch(url, { method: "POST" });
        assert.equal(blockedRes.status, 429, "11th request must be rate limited with 429");
        const body = await blockedRes.json();
        assert.equal(body.message, "Too many upload requests. Please try again later.");
    } finally {
        await new Promise((resolve) => server.close(resolve));
        await resetLocalLimits();
    }
});

test("Authorization checks still apply on targeted routes before execution", async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));

    try {
        const port = server.address().port;

        // 1. Challenge issuance requires authorization
        const challengeRes = await fetch(`http://127.0.0.1:${port}/api/students/507f1f77bcf86cd799439011/verification/challenge`, {
            method: "POST",
            headers: { "Content-Type": "application/json" }
        });
        assert.equal(challengeRes.status, 401, "Unauthenticated challenge issuance must return 401");
        const challengeBody = await challengeRes.json();
        assert.equal(challengeBody.message, "Authentication required");

        // 2. Verification redemption requires authorization
        const verifyRes = await fetch(`http://127.0.0.1:${port}/api/students/verification/verify`, {
            method: "POST",
            headers: { "Content-Type": "application/json" }
        });
        assert.equal(verifyRes.status, 401, "Unauthenticated verification redemption must return 401");
        const verifyBody = await verifyRes.json();
        assert.equal(verifyBody.message, "Authentication required");

        // 3. Upload endpoint requires authorization
        const uploadRes = await fetch(`http://127.0.0.1:${port}/api/users/upload`, {
            method: "POST"
        });
        assert.equal(uploadRes.status, 401, "Unauthenticated upload must return 401");
        const uploadBody = await uploadRes.json();
        assert.equal(uploadBody.message, "Authentication required");
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

