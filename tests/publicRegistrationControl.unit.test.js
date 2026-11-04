const assert = require("node:assert/strict");
const { test } = require("node:test");
const bcrypt = require("bcrypt");
const { createAuthControllers } = require("../controllers/authControllers");
const { resolvePublicRegistration } = require("../config/runtimeConfig");

const mockResponse = () => ({
    statusCode: 200,
    body: undefined,
    status(code) {
        this.statusCode = code;
        return this;
    },
    json(body) {
        this.body = body;
        return this;
    }
});

const validRegistrationPayload = {
    name: "Valid User",
    email: "valid.user@astu.edu.et",
    password: "StrongPassword123"
};

const setupTestController = ({
    isRegistrationEnabled,
    existingUser = null
} = {}) => {
    const dbFindCalls = [];
    const dbCreateCalls = [];
    const hashCalls = [];

    const controller = createAuthControllers({
        UserModel: {
            findOne: async (...args) => {
                dbFindCalls.push(args);
                return existingUser;
            },
            create: async (doc) => {
                dbCreateCalls.push(doc);
                return { _id: "new-user-id", ...doc };
            }
        },
        bcryptModule: {
            hash: async (password, rounds) => {
                hashCalls.push({ password, rounds });
                return "mocked-bcrypt-hash";
            },
            compare: async (pwd, hash) => hash === "correct-hash"
        },
        jwtModule: {
            sign: () => "mocked-jwt-token"
        },
        secret: () => "test-secret-at-least-32-bytes-long",
        ...(isRegistrationEnabled !== undefined ? { isRegistrationEnabled } : {})
    });

    return { controller, dbFindCalls, dbCreateCalls, hashCalls };
};

test("registration is rejected with HTTP 403 when registration is explicitly disabled", async () => {
    const { controller, dbFindCalls, dbCreateCalls, hashCalls } = setupTestController({
        isRegistrationEnabled: () => false
    });

    const res = mockResponse();
    await controller.register({ body: validRegistrationPayload }, res);

    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.body, {
        message: "Account creation is unavailable. Please contact your ASTU administrator."
    });
    // Strict requirement: No DB queries and no password hashing when disabled
    assert.equal(dbFindCalls.length, 0, "No database find queries must be executed when registration is disabled");
    assert.equal(dbCreateCalls.length, 0, "No database create queries must be executed when registration is disabled");
    assert.equal(hashCalls.length, 0, "No password hashing must be executed when registration is disabled");
});

test("registration is rejected with HTTP 403 in production environment by default", async () => {
    const originalEnv = { ...process.env };
    process.env.NODE_ENV = "production";
    delete process.env.ENABLE_PUBLIC_REGISTRATION;

    try {
        const { controller, dbFindCalls, hashCalls } = setupTestController();
        const res = mockResponse();
        await controller.register({ body: validRegistrationPayload }, res);

        assert.equal(res.statusCode, 403);
        assert.deepEqual(res.body, {
            message: "Account creation is unavailable. Please contact your ASTU administrator."
        });
        assert.equal(dbFindCalls.length, 0);
        assert.equal(hashCalls.length, 0);
    } finally {
        process.env = originalEnv;
    }
});

test("registration succeeds with HTTP 201 when registration is explicitly enabled", async () => {
    const { controller, dbFindCalls, dbCreateCalls, hashCalls } = setupTestController({
        isRegistrationEnabled: () => true
    });

    const res = mockResponse();
    await controller.register({ body: validRegistrationPayload }, res);

    assert.equal(res.statusCode, 201);
    assert.equal(res.body.message, "User registered successfully");
    assert.equal(res.body.user.email, "valid.user@astu.edu.et");
    assert.equal(res.body.user.role, "user");
    assert.equal(dbFindCalls.length, 1);
    assert.equal(dbCreateCalls.length, 1);
    assert.equal(hashCalls.length, 1);
});

test("request body parameters cannot override registration configuration", async () => {
    const { controller, dbFindCalls, hashCalls } = setupTestController({
        isRegistrationEnabled: () => false
    });

    const res = mockResponse();
    await controller.register({
        body: {
            ...validRegistrationPayload,
            ENABLE_PUBLIC_REGISTRATION: true,
            isRegistrationEnabled: true,
            publicRegistration: true
        }
    }, res);

    assert.equal(res.statusCode, 403);
    assert.equal(dbFindCalls.length, 0);
    assert.equal(hashCalls.length, 0);
});

test("invalid configuration values fail safely to closed state (HTTP 403)", async () => {
    const { controller, dbFindCalls, hashCalls } = setupTestController({
        isRegistrationEnabled: () => {
            throw new Error("Invalid configuration");
        }
    });

    const res = mockResponse();
    await controller.register({ body: validRegistrationPayload }, res);

    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.body, {
        message: "Account creation is unavailable. Please contact your ASTU administrator."
    });
    assert.equal(dbFindCalls.length, 0);
    assert.equal(hashCalls.length, 0);
});

test("login functionality remains unaffected by registration feature flag", async () => {
    const { controller } = setupTestController({
        isRegistrationEnabled: () => false,
        existingUser: {
            _id: "user-123",
            name: "Existing User",
            email: "existing@astu.edu.et",
            password: "correct-hash",
            role: "user"
        }
    });

    const res = mockResponse();
    await controller.login({
        body: {
            email: "existing@astu.edu.et",
            password: "correct-hash"
        }
    }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.message, "Login successful");
    assert.ok(res.body.token, "JWT token must be issued on successful login");
});

