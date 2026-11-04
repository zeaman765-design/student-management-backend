const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
    DEFAULT_DEVELOPMENT_ORIGIN,
    validateMongoUri,
    validateJwtSecret,
    resolveAllowedCorsOrigins,
    createCorsOriginCallback,
    resolveTrustProxy,
    resolveResendConfig,
    resolvePublicRegistration,
    validateRuntimeEnvironment
} = require("../config/runtimeConfig");

test("MongoDB URI validation accepts configured Mongo schemes without exposing values", () => {
    assert.equal(validateMongoUri("mongodb://127.0.0.1:27017/astu"), "mongodb://127.0.0.1:27017/astu");
    assert.equal(validateMongoUri("mongodb+srv://cluster.invalid/astu"), "mongodb+srv://cluster.invalid/astu");
});

test("MongoDB URI validation rejects missing, malformed, and placeholder values", () => {
    for (const value of [undefined, "", "  ", "replace_me", "<MONGODB_URI>", "http://127.0.0.1/db", "mongodb://example.com/db"]) {
        assert.throws(() => validateMongoUri(value), { name: "RuntimeConfigurationError" });
    }
});

test("JWT secret validation rejects empty, short, placeholder, and clearly weak values", () => {
    for (const value of [undefined, "", "short", "your_jwt_secret_value", "a".repeat(40), "password".repeat(6), "abcd".repeat(8)]) {
        assert.throws(() => validateJwtSecret(value), { name: "RuntimeConfigurationError" });
    }
    const strongSecret = "F3c7bA1eD9f0A4c6B8d2E5a7C1f9D3b6";
    assert.equal(validateJwtSecret(strongSecret), strongSecret);
});

test("CORS uses the known local development origin and requires explicit production origins", () => {
    assert.deepEqual(resolveAllowedCorsOrigins({ NODE_ENV: "development" }), [DEFAULT_DEVELOPMENT_ORIGIN]);
    assert.deepEqual(resolveAllowedCorsOrigins({ NODE_ENV: "production" }), []);
    assert.deepEqual(resolveAllowedCorsOrigins({ NODE_ENV: "production", ASTU_CORS_ORIGINS: "https://portal.astu.edu.et" }), ["https://portal.astu.edu.et"]);
    for (const value of ["*", "https://site.invalid/path", "https://user:pass@site.invalid", "ftp://site.invalid", "https://site.invalid/"]) {
        assert.throws(() => resolveAllowedCorsOrigins({ ASTU_CORS_ORIGINS: value }), { name: "RuntimeConfigurationError" });
    }
});

test("CORS callback rejects unknown and absent origins and reflects only exact allowed origins", () => {
    const callback = createCorsOriginCallback(() => ({
        NODE_ENV: "production",
        ASTU_CORS_ORIGINS: "https://portal.astu.edu.et"
    }));
    const check = (origin) => new Promise((resolve, reject) => callback(origin, (error, allowed) => error ? reject(error) : resolve(allowed)));
    return Promise.all([
        check("https://portal.astu.edu.et").then((allowed) => assert.equal(allowed, "https://portal.astu.edu.et")),
        check("https://attacker.invalid").then((allowed) => assert.equal(allowed, false)),
        check(undefined).then((allowed) => assert.equal(allowed, false))
    ]);
});

test("runtime validation returns only non-secret configuration and rejects weak JWT values", () => {
    const validated = validateRuntimeEnvironment({
        MONGODB_URI: "mongodb://127.0.0.1:27017/astu",
        JWT_SECRET: "F3c7bA1eD9f0A4c6B8d2E5a7C1f9D3b6",
        NODE_ENV: "production"
    });
    assert.deepEqual(validated, {
        allowedCorsOrigins: [],
        trustProxy: false,
        emailDelivery: { configured: false, fromEmail: null },
        publicRegistration: false
    });
    assert.equal(JSON.stringify(validated).includes("JWT"), false);
    assert.equal(JSON.stringify(validated).includes("RESEND"), false);
});

test("public registration defaults to disabled in production and enabled in non-production", () => {
    assert.equal(resolvePublicRegistration({ NODE_ENV: "production" }), false);
    assert.equal(resolvePublicRegistration({ NODE_ENV: "production", ENABLE_PUBLIC_REGISTRATION: "" }), false);
    assert.equal(resolvePublicRegistration({ NODE_ENV: "development" }), true);
    assert.equal(resolvePublicRegistration({ NODE_ENV: "test" }), true);
    assert.equal(resolvePublicRegistration({}), true);
});

test("public registration accepts explicit boolean and string values", () => {
    assert.equal(resolvePublicRegistration({ ENABLE_PUBLIC_REGISTRATION: "true" }), true);
    assert.equal(resolvePublicRegistration({ ENABLE_PUBLIC_REGISTRATION: true }), true);
    assert.equal(resolvePublicRegistration({ ENABLE_PUBLIC_REGISTRATION: "false" }), false);
    assert.equal(resolvePublicRegistration({ ENABLE_PUBLIC_REGISTRATION: false }), false);
    assert.equal(resolvePublicRegistration({ NODE_ENV: "production", ENABLE_PUBLIC_REGISTRATION: "true" }), true);
    assert.equal(resolvePublicRegistration({ NODE_ENV: "development", ENABLE_PUBLIC_REGISTRATION: "false" }), false);
});

test("public registration rejects non-boolean values and fails safely", () => {
    for (const value of ["yes", "no", "1", "0", 1, 0, "enabled", "disabled", "null", {}, []]) {
        assert.throws(
            () => resolvePublicRegistration({ ENABLE_PUBLIC_REGISTRATION: value }),
            (err) => err.name === "RuntimeConfigurationError" && err.message.includes("ENABLE_PUBLIC_REGISTRATION must be 'true' or 'false'")
        );
    }
});

test("trust proxy defaults to false and accepts explicit integer hop count", () => {
    assert.equal(resolveTrustProxy({}), false);
    assert.equal(resolveTrustProxy({ ASTU_TRUST_PROXY: "" }), false);
    assert.equal(resolveTrustProxy({ ASTU_TRUST_PROXY: "false" }), false);
    assert.equal(resolveTrustProxy({ ASTU_TRUST_PROXY: false }), false);
    assert.equal(resolveTrustProxy({ ASTU_TRUST_PROXY: "1" }), 1);
    assert.equal(resolveTrustProxy({ ASTU_TRUST_PROXY: 1 }), 1);
    assert.equal(resolveTrustProxy({ ASTU_TRUST_PROXY: "2" }), 2);
    assert.equal(resolveTrustProxy({ ASTU_TRUST_PROXY: 10 }), 10);
});

test("trust proxy rejects boolean true and invalid hop count values", () => {
    for (const value of [true, "true"]) {
        assert.throws(
            () => resolveTrustProxy({ ASTU_TRUST_PROXY: value }),
            (err) => err.name === "RuntimeConfigurationError" && err.message.includes("cannot be set to true")
        );
    }
    for (const value of ["0", 0, "-1", -1, "11", 11, "abc", "*", "1.5"]) {
        assert.throws(
            () => resolveTrustProxy({ ASTU_TRUST_PROXY: value }),
            (err) => err.name === "RuntimeConfigurationError" && err.message.includes("positive integer hop count")
        );
    }
});

test("Resend config resolves safe default unconfigured state", () => {
    assert.deepEqual(resolveResendConfig({}), {
        configured: false,
        apiKey: null,
        fromEmail: null
    });
    assert.deepEqual(resolveResendConfig({ RESEND_API_KEY: "", RESEND_FROM_EMAIL: "" }), {
        configured: false,
        apiKey: null,
        fromEmail: null
    });
});

test("Resend config accepts valid API key and sender email address formats", () => {
    const validKey = "re_1234567890abcdef_9876543210";
    const plainFrom = "noreply@astu.edu.et";
    const formattedFrom = "ASTU Registrar <noreply@astu.edu.et>";

    assert.deepEqual(resolveResendConfig({
        RESEND_API_KEY: validKey,
        RESEND_FROM_EMAIL: plainFrom
    }), {
        configured: true,
        apiKey: validKey,
        fromEmail: plainFrom
    });

    assert.deepEqual(resolveResendConfig({
        RESEND_API_KEY: validKey,
        RESEND_FROM_EMAIL: formattedFrom
    }), {
        configured: true,
        apiKey: validKey,
        fromEmail: formattedFrom
    });
});

test("Resend config requires both API key and sender address when either is configured", () => {
    const validKey = "re_1234567890abcdef_9876543210";
    const validFrom = "noreply@astu.edu.et";

    assert.throws(
        () => resolveResendConfig({ RESEND_API_KEY: validKey }),
        (err) => err.name === "RuntimeConfigurationError" && err.message.includes("RESEND_FROM_EMAIL is required")
    );

    assert.throws(
        () => resolveResendConfig({ RESEND_FROM_EMAIL: validFrom }),
        (err) => err.name === "RuntimeConfigurationError" && err.message.includes("RESEND_API_KEY is required")
    );
});

test("Resend config rejects malformed and placeholder API keys and email addresses", () => {
    const validKey = "re_1234567890abcdef_9876543210";
    const validFrom = "noreply@astu.edu.et";

    // Invalid API keys
    for (const key of ["short", "re_short", "re_placeholder_12345", "re_your_api_key_123", "re_api_key_sample123", "   re_trimmed_fail_12345"]) {
        assert.throws(
            () => resolveResendConfig({ RESEND_API_KEY: key, RESEND_FROM_EMAIL: validFrom }),
            (err) => err.name === "RuntimeConfigurationError" && err.message.includes("RESEND_API_KEY")
        );
    }

    // Invalid sender emails
    for (const from of ["invalid-email", "ASTU <invalid>", "user@example.com", "ASTU Registrar <replace_me@astu.edu.et>", "  noreply@astu.edu.et  "]) {
        assert.throws(
            () => resolveResendConfig({ RESEND_API_KEY: validKey, RESEND_FROM_EMAIL: from }),
            (err) => err.name === "RuntimeConfigurationError" && err.message.includes("RESEND_FROM_EMAIL")
        );
    }
});
