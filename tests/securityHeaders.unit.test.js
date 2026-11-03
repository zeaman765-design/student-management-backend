const assert = require("node:assert/strict");
const { test } = require("node:test");
const http = require("node:http");
const { app } = require("../index");

test("Express application mounts Helmet and configures required HTTP security headers", async () => {
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));

    try {
        const port = server.address().port;
        const response = await fetch(`http://127.0.0.1:${port}/`, {
            headers: {
                Origin: "http://localhost:5173"
            }
        });

        assert.equal(response.status, 200);

        // 1. X-Powered-By header is removed
        assert.equal(response.headers.get("x-powered-by"), null, "X-Powered-By header must be disabled");

        // 2. MIME sniffing protection
        assert.equal(response.headers.get("x-content-type-options"), "nosniff", "X-Content-Type-Options must be nosniff");

        // 3. Clickjacking protection
        assert.equal(response.headers.get("x-frame-options"), "SAMEORIGIN", "X-Frame-Options must be SAMEORIGIN");

        // 4. Cross-Origin Resource Policy configured for cross-origin frontend
        assert.equal(response.headers.get("cross-origin-resource-policy"), "cross-origin", "CORP header must allow cross-origin");

        // 5. Restrictive Content Security Policy is disabled for JSON REST API
        assert.equal(response.headers.get("content-security-policy"), null, "CSP must not be injected into API responses");

        // 6. CORS behavior is preserved
        assert.equal(response.headers.get("access-control-allow-origin"), "http://localhost:5173", "CORS header must be preserved");
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

