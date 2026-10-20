const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const { createProtect } = require("../middleware/authMiddleware");

// Test-only secret. This is not a real credential or configuration value.
const TEST_SECRET = "F3c7bA1eD9f0A4c6B8d2E5a7C1f9D3b6";
const USER_ID = "507f1f77bcf86cd799439011";

const activeUser = {
    _id: USER_ID,
    name: "Test User",
    email: "test@example.test",
    role: "user",
    disabledAt: undefined,
    authorizationVersion: 0
};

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

const signToken = (claims = {}, options = {}) => jwt.sign(
    { userId: USER_ID, authorizationVersion: 0, ...claims },
    TEST_SECRET,
    { algorithm: "HS256", expiresIn: "1h", ...options }
);

const runProtect = async ({ token, authorization, userRecord = activeUser } = {}) => {
    let lookedUp = false;
    const protect = createProtect({
        jwtModule: jwt,
        UserModel: {
            findById: () => ({
                select: async () => {
                    lookedUp = true;
                    return userRecord;
                }
            })
        },
        secret: () => TEST_SECRET
    });

    const req = { headers: {} };
    if (authorization !== undefined) {
        req.headers.authorization = authorization;
    } else if (token !== undefined) {
        req.headers.authorization = `Bearer ${token}`;
    }

    const res = response();
    let passed = false;
    await protect(req, res, () => { passed = true; });
    return { req, res, passed, lookedUp };
};

test("a real HS256 token authenticates an active account without trusting the legacy role", async () => {
    const token = signToken({ role: "admin" });
    const result = await runProtect({
        token,
        userRecord: { ...activeUser, role: "user" }
    });

    assert.equal(result.passed, true);
    assert.equal(result.lookedUp, true);
    assert.equal(result.req.user.userId, USER_ID);
    assert.equal("role" in result.req.user, false);
});

test("an expired real JWT is rejected before any user lookup", async () => {
    const token = signToken({}, { expiresIn: -1 });
    const result = await runProtect({ token });

    assert.equal(result.passed, false);
    assert.equal(result.res.statusCode, 401);
    assert.deepEqual(result.res.body, { message: "Invalid or expired token" });
    assert.equal(result.lookedUp, false);
});

test("a token with a tampered signature is rejected", async () => {
    const token = signToken();
    const signatureStart = token.lastIndexOf(".") + 1;
    const replacement = token[signatureStart] === "a" ? "b" : "a";
    const tampered = token.slice(0, signatureStart) + replacement + token.slice(signatureStart + 1);

    const result = await runProtect({ token: tampered });

    assert.equal(result.passed, false);
    assert.equal(result.res.statusCode, 401);
    assert.equal(result.lookedUp, false);
});

test("malformed tokens and missing or malformed authorization headers are rejected", async () => {
    const malformedToken = await runProtect({ token: "not-a-jwt" });
    assert.equal(malformedToken.res.statusCode, 401);
    assert.equal(malformedToken.passed, false);

    const missingHeader = await runProtect({});
    assert.equal(missingHeader.res.statusCode, 401);
    assert.deepEqual(missingHeader.res.body, { message: "Authentication required" });

    const wrongScheme = await runProtect({ authorization: "Token abc" });
    assert.equal(wrongScheme.res.statusCode, 401);
    assert.deepEqual(wrongScheme.res.body, { message: "Authentication required" });
});

test("an unsigned alg:none token is rejected", async () => {
    const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(JSON.stringify({ userId: USER_ID, authorizationVersion: 0 })).toString("base64url");
    const token = `${header}.${payload}.`;

    const result = await runProtect({ token });

    assert.equal(result.passed, false);
    assert.equal(result.res.statusCode, 401);
    assert.equal(result.lookedUp, false);
});

for (const algorithm of ["HS384", "HS512"]) {
    test(`${algorithm} tokens are rejected`, async () => {
        const token = jwt.sign(
            { userId: USER_ID, authorizationVersion: 0 },
            TEST_SECRET,
            { algorithm, expiresIn: "1h" }
        );
        const result = await runProtect({ token });

        assert.equal(result.passed, false, `${algorithm} token must not authenticate`);
        assert.equal(result.res.statusCode, 401, `${algorithm} token must return 401`);
    });
}

test("JWT tests remain database-free", () => {
    assert.equal(mongoose.connection.readyState, 0);
});
