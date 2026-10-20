const assert = require("node:assert/strict");
const { test } = require("node:test");
const bcrypt = require("bcrypt");
const { createAuthControllers } = require("../controllers/authControllers");

const response = () => ({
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

const activeUser = {
    _id: "user-1",
    name: "Test User",
    email: "test@example.test",
    password: "stored-hash",
    role: "user"
};

const createControllers = ({ user = null, compare = async () => false, hash = async () => "hashed", create, updateOne } = {}) => {
    const created = [];
    const hashCalls = [];
    const signCalls = [];
    const updateCalls = [];

    const controller = createAuthControllers({
        UserModel: {
            findOne: async () => user,
            create: async (document) => {
                if (create) return create(document);
                created.push(document);
                return { _id: "new-user", ...document };
            },
            updateOne: async (...args) => {
                updateCalls.push(args);
                if (updateOne) return updateOne(...args);
                return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
            }
        },
        bcryptModule: {
            compare,
            hash: async (password, rounds) => {
                hashCalls.push({ password, rounds });
                return hash(password, rounds);
            }
        },
        jwtModule: {
            sign: (payload, secret, options) => {
                signCalls.push({ payload, secret, options });
                return "signed-token";
            }
        },
        secret: () => "test-secret"
    });

    return { controller, created, hashCalls, signCalls, updateCalls };
};

test("login with a wrong password returns a generic 401 and issues no token", async () => {
    const { controller, signCalls } = createControllers({
        user: activeUser,
        compare: async () => false
    });

    const res = response();
    await controller.login({ body: { email: activeUser.email, password: "wrong-password" } }, res);

    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, { message: "Invalid email or password" });
    assert.equal(signCalls.length, 0);
});

test("login for a disabled account returns the same generic 401 and issues no token", async () => {
    const { controller, signCalls } = createControllers({
        user: { ...activeUser, disabledAt: new Date("2026-01-01T00:00:00Z") },
        compare: async () => true
    });

    const res = response();
    await controller.login({ body: { email: activeUser.email, password: "correct-password" } }, res);

    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, { message: "Invalid email or password" });
    assert.equal(signCalls.length, 0);
});

test("registration hashes the password and returns no password field", async () => {
    const { controller, created } = createControllers({ hash: bcrypt.hash });
    const plaintext = "StrongPassword1";

    const res = response();
    await controller.register({
        body: {
            name: "  Test User  ",
            email: "TEST@Example.Test",
            password: plaintext
        }
    }, res);

    assert.equal(res.statusCode, 201);
    assert.equal(created.length, 1);
    assert.notEqual(created[0].password, plaintext);
    assert.match(created[0].password, /^\$2[aby]\$10\$/);
    assert.equal(await bcrypt.compare(plaintext, created[0].password), true);
    assert.equal(created[0].role, "user");
    assert.equal(created[0].name, "Test User");
    assert.equal(created[0].email, "test@example.test");
    assert.deepEqual(Object.keys(res.body.user).sort(), ["email", "id", "name", "role"]);
    assert.equal("password" in res.body.user, false);
});

test("registration rejects missing and invalid fields before hashing or creating", async () => {
    const cases = [
        ["missing fields", {}],
        ["short password", { name: "Test User", email: "test@example.test", password: "1234567" }],
        ["invalid email", { name: "Test User", email: "not-an-email", password: "12345678" }],
        ["short name", { name: "A", email: "test@example.test", password: "12345678" }]
    ];

    for (const [label, body] of cases) {
        const { controller, created, hashCalls } = createControllers();
        const res = response();

        await controller.register({ body }, res);

        assert.equal(res.statusCode, 400, label);
        assert.equal(hashCalls.length, 0, `${label} must not hash`);
        assert.equal(created.length, 0, `${label} must not create a user`);
    }
});

test("registration rejects an email that already exists before hashing", async () => {
    const { controller, created, hashCalls } = createControllers({ user: activeUser });
    const res = response();

    await controller.register({
        body: { name: "Test User", email: activeUser.email, password: "12345678" }
    }, res);

    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { message: "User already exists" });
    assert.equal(hashCalls.length, 0);
    assert.equal(created.length, 0);
});

test("registration handles a duplicate-key race as a safe 400 response", async () => {
    const duplicateError = Object.assign(new Error("duplicate key"), { code: 11000 });
    const { controller, hashCalls } = createControllers({
        create: async () => { throw duplicateError; }
    });
    const res = response();

    await controller.register({
        body: { name: "Test User", email: "test@example.test", password: "12345678" }
    }, res);

    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { message: "Email already exists" });
    assert.equal(hashCalls.length, 1);
});

test("registration rejects missing, non-object, and non-string payload fields before hashing", async () => {
    const cases = [
        ["missing body", {}],
        ["null body", { body: null }],
        ["string body", { body: "not-an-object" }],
        ["array body", { body: [] }],
        ["numeric name", { body: { name: 123, email: "test@example.test", password: "12345678" } }],
        ["numeric email", { body: { name: "Test User", email: 123, password: "12345678" } }],
        ["numeric password", { body: { name: "Test User", email: "test@example.test", password: 12345678 } }]
    ];

    for (const [label, request] of cases) {
        const { controller, created, hashCalls } = createControllers();
        const res = response();

        await controller.register(request, res);

        assert.equal(res.statusCode, 400, label);
        assert.equal(hashCalls.length, 0, `${label} must not hash`);
        assert.equal(created.length, 0, `${label} must not create a user`);
    }
});

test("registration always reports the created account as an ordinary user", async () => {
    const { controller } = createControllers({
        create: async (document) => ({ ...document, _id: "new-user", role: "admin" })
    });
    const res = response();

    await controller.register({
        body: { name: "Test User", email: "test@example.test", password: "12345678" }
    }, res);

    assert.equal(res.statusCode, 201);
    assert.equal(res.body.user.role, "user");
});

test("login signs a compatible token using HS256", async () => {
    const { controller, signCalls } = createControllers({
        user: activeUser,
        compare: async () => true
    });
    const res = response();

    await controller.login({ body: { email: activeUser.email, password: "correct-password" } }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.token, "signed-token");
    assert.equal(signCalls.length, 1);
    assert.deepEqual(signCalls[0].options, { algorithm: "HS256", expiresIn: "1h" });
});

test("login rejects missing, non-object, and non-string payload fields before lookup", async () => {
    const cases = [
        ["missing body", {}],
        ["null body", { body: null }],
        ["array body", { body: [] }],
        ["numeric email", { body: { email: 123, password: "12345678" } }],
        ["numeric password", { body: { email: "test@example.test", password: 12345678 } }]
    ];

    for (const [label, request] of cases) {
        const { controller, signCalls } = createControllers();
        const res = response();

        await controller.login(request, res);

        assert.equal(res.statusCode, 400, label);
        assert.equal(signCalls.length, 0, `${label} must not issue a token`);
    }
});

test("logout increments the authorization version so the presented token becomes stale", async () => {
    const { controller, updateCalls } = createControllers();
    const res = response();

    await controller.logout({ user: { _id: "user-1" } }, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { message: "Logout successful" });
    assert.deepEqual(updateCalls, [
        [{ _id: "user-1" }, { $inc: { authorizationVersion: 1 } }]
    ]);
});

test("logout requires authentication", async () => {
    const { controller, updateCalls } = createControllers();
    const res = response();

    await controller.logout({}, res);

    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, { message: "Authentication required" });
    assert.equal(updateCalls.length, 0);
});

test("logout reports an unavailable revocation store without leaking details", async () => {
    const { controller } = createControllers({
        updateOne: async () => { throw new Error("private database detail"); }
    });
    const res = response();

    await controller.logout({ user: { _id: "user-1" } }, res);

    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, { message: "Logout could not be completed" });
});

test("login fails generically when the stored password hash is missing or malformed", async () => {
    const cases = [
        ["missing hash", { password: undefined }],
        ["non-string hash", { password: { hash: "not-a-hash" } }]
    ];

    for (const [label, storedPassword] of cases) {
        const { controller, signCalls } = createControllers({
            user: { ...activeUser, ...storedPassword },
            compare: async () => { throw new Error("invalid hash"); }
        });
        const res = response();

        await controller.login({ body: { email: activeUser.email, password: "correct-password" } }, res);

        assert.equal(res.statusCode, 401, label);
        assert.deepEqual(res.body, { message: "Invalid email or password" }, label);
        assert.equal(signCalls.length, 0, label);
    }
});

test("registration rejects passwords longer than bcrypt's 72-byte limit before hashing", async () => {
    const { controller, created, hashCalls } = createControllers();
    const res = response();

    await controller.register({
        body: { name: "Test User", email: "test@example.test", password: "a".repeat(73) }
    }, res);

    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.body, { message: "Password must be at most 72 bytes" });
    assert.equal(hashCalls.length, 0);
    assert.equal(created.length, 0);
});

test("registration rejects over-long names and emails before hashing", async () => {
    const cases = [
        ["long name", { name: "N".repeat(101), email: "test@example.test", password: "12345678" }],
        ["long email", { name: "Test User", email: `${"a".repeat(250)}@example.test`, password: "12345678" }]
    ];

    for (const [label, body] of cases) {
        const { controller, created, hashCalls } = createControllers();
        const res = response();

        await controller.register({ body }, res);

        assert.equal(res.statusCode, 400, label);
        assert.equal(hashCalls.length, 0, `${label} must not hash`);
        assert.equal(created.length, 0, `${label} must not create a user`);
    }
});

test("logout accepts the canonical userId supplied by the auth middleware", async () => {
    const { controller, updateCalls } = createControllers();
    const res = response();

    await controller.logout({ user: { userId: "user-1" } }, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(updateCalls, [
        [{ _id: "user-1" }, { $inc: { authorizationVersion: 1 } }]
    ]);
});
