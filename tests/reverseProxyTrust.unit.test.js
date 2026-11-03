const assert = require("node:assert/strict");
const { test, describe, before, after } = require("node:test");
const http = require("node:http");
const express = require("express");
const { rateLimit } = require("express-rate-limit");
const { resolveTrustProxy, validateRuntimeEnvironment } = require("../config/runtimeConfig");
const { app } = require("../index");

describe("Reverse Proxy and Client IP Resolution", () => {
    test("ASTU_TRUST_PROXY default is false and resolves req.ip from socket address only", async () => {
        const testApp = express();
        const proxySetting = resolveTrustProxy({});
        assert.equal(proxySetting, false);
        if (proxySetting !== false) {
            testApp.set("trust proxy", proxySetting);
        }

        testApp.get("/test-ip", (req, res) => {
            res.json({ ip: req.ip });
        });

        const server = http.createServer(testApp);
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const port = server.address().port;

        try {
            // Send request with spoofed X-Forwarded-For
            const res = await fetch(`http://127.0.0.1:${port}/test-ip`, {
                headers: { "x-forwarded-for": "198.51.100.1" }
            });
            const data = await res.json();
            // With trust proxy false, req.ip must be the direct socket address (127.0.0.1), ignoring the header
            assert.equal(data.ip, "127.0.0.1");
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });

    test("ASTU_TRUST_PROXY='1' trusts Render reverse proxy and resolves client IP accurately", async () => {
        const testApp = express();
        const proxySetting = resolveTrustProxy({ ASTU_TRUST_PROXY: "1" });
        assert.equal(proxySetting, 1);
        testApp.set("trust proxy", proxySetting);

        testApp.get("/test-ip", (req, res) => {
            res.json({ ip: req.ip, ips: req.ips });
        });

        const server = http.createServer(testApp);
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const port = server.address().port;

        try {
            // Render appends real client IP (203.0.113.195) to X-Forwarded-For
            const res = await fetch(`http://127.0.0.1:${port}/test-ip`, {
                headers: { "x-forwarded-for": "203.0.113.195" }
            });
            const data = await res.json();
            assert.equal(data.ip, "203.0.113.195");
            assert.deepEqual(data.ips, ["203.0.113.195"]);
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });

    test("ASTU_TRUST_PROXY='1' prevents rate limit bypass via spoofed X-Forwarded-For prefixes", async () => {
        const testApp = express();
        testApp.set("trust proxy", resolveTrustProxy({ ASTU_TRUST_PROXY: "1" }));

        // Strict limiter for test: max 2 requests
        testApp.use(rateLimit({
            windowMs: 60 * 1000,
            limit: 2,
            standardHeaders: true,
            legacyHeaders: false
        }));

        testApp.get("/test-endpoint", (req, res) => {
            res.json({ success: true, ip: req.ip });
        });

        const server = http.createServer(testApp);
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const port = server.address().port;

        try {
            // Request 1: Attacker sends spoofed prefix "1.1.1.1", Render appends "203.0.113.50"
            const res1 = await fetch(`http://127.0.0.1:${port}/test-endpoint`, {
                headers: { "x-forwarded-for": "1.1.1.1, 203.0.113.50" }
            });
            assert.equal(res1.status, 200);
            const data1 = await res1.json();
            assert.equal(data1.ip, "203.0.113.50");

            // Request 2: Attacker changes spoofed prefix to "2.2.2.2", Render still appends "203.0.113.50"
            const res2 = await fetch(`http://127.0.0.1:${port}/test-endpoint`, {
                headers: { "x-forwarded-for": "2.2.2.2, 203.0.113.50" }
            });
            assert.equal(res2.status, 200);
            const data2 = await res2.json();
            assert.equal(data2.ip, "203.0.113.50");

            // Request 3: Attacker changes spoofed prefix to "3.3.3.3" - MUST BE BLOCKED (HTTP 429)
            // because trust proxy 1 evaluates the client IP as 203.0.113.50 regardless of prefix
            const res3 = await fetch(`http://127.0.0.1:${port}/test-endpoint`, {
                headers: { "x-forwarded-for": "3.3.3.3, 203.0.113.50" }
            });
            assert.equal(res3.status, 429);

            // Request from different legitimate client IP (198.51.100.77) must NOT be blocked
            const resOther = await fetch(`http://127.0.0.1:${port}/test-endpoint`, {
                headers: { "x-forwarded-for": "198.51.100.77" }
            });
            assert.equal(resOther.status, 200);
            const dataOther = await resOther.json();
            assert.equal(dataOther.ip, "198.51.100.77");
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });

    test("startup validation fails if ASTU_TRUST_PROXY is true or invalid", () => {
        assert.throws(() => validateRuntimeEnvironment({
            MONGODB_URI: "mongodb://127.0.0.1:27017/astu",
            JWT_SECRET: "F3c7bA1eD9f0A4c6B8d2E5a7C1f9D3b6",
            ASTU_TRUST_PROXY: "true"
        }), {
            name: "RuntimeConfigurationError",
            message: /ASTU_TRUST_PROXY cannot be set to true/
        });

        assert.throws(() => validateRuntimeEnvironment({
            MONGODB_URI: "mongodb://127.0.0.1:27017/astu",
            JWT_SECRET: "F3c7bA1eD9f0A4c6B8d2E5a7C1f9D3b6",
            ASTU_TRUST_PROXY: "bogus"
        }), {
            name: "RuntimeConfigurationError",
            message: /positive integer hop count/
        });
    });
});

