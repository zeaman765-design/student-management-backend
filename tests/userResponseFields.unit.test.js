const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const User = require("../models/User");
const { getAllUsers, getProfile } = require("../controllers/userController");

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

const queryReturning = (result, capture) => ({
    select(projection) {
        capture.push(projection);
        return Promise.resolve(result);
    }
});

const profileFixture = {
    _id: "user-1",
    name: "Test User",
    email: "test@example.test",
    role: "user",
    disabledAt: new Date("2026-01-03T00:00:00Z"),
    authorizationVersion: 2,
    __v: 1,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-02T00:00:00Z")
};

const PUBLIC_USER_FIELDS = ["_id", "email", "name", "role"];
const INTERNAL_USER_FIELDS = ["authorizationVersion", "disabledAt", "__v", "createdAt", "updatedAt", "password"];

const assertPublicUserShape = (user, label) => {
    assert.deepEqual(Object.keys(user).sort(), PUBLIC_USER_FIELDS, `${label} must expose only public fields`);
    for (const field of INTERNAL_USER_FIELDS) {
        assert.equal(field in user, false, `${label} must omit ${field}`);
    }
};

test("profile requests the password projection and returns no password field", async () => {
    const projections = [];
    let lookedUpId;
    const originalFindById = User.findById;

    User.findById = (id) => {
        lookedUpId = id;
        return queryReturning(profileFixture, projections);
    };

    try {
        const res = response();
        await getProfile({ user: { userId: "user-1", _id: "user-1" } }, res);

        assert.equal(res.statusCode, 200);
        assert.equal(lookedUpId, "user-1");
        assert.deepEqual(projections, ["-password"]);
        assert.deepEqual(Object.keys(res.body).sort(), ["message", "user"]);
        assert.equal("password" in res.body.user, false);
        assert.equal(res.body.user.email, profileFixture.email);
    } finally {
        User.findById = originalFindById;
    }
});

test("admin user listing requests the password projection and returns no password field", async () => {
    const projections = [];
    const originalFind = User.find;

    User.find = () => queryReturning([profileFixture], projections);

    try {
        const res = response();
        await getAllUsers({ user: { userId: "admin-1", _id: "admin-1" } }, res);

        assert.equal(res.statusCode, 200);
        assert.deepEqual(projections, ["-password"]);
        assert.deepEqual(Object.keys(res.body).sort(), ["message", "users"]);
        assert.equal(res.body.users.length, 1);
        assert.equal("password" in res.body.users[0], false);
    } finally {
        User.find = originalFind;
    }
});

test("profile requires an authenticated user id before querying", async () => {
    const res = response();
    await getProfile({ user: {} }, res);

    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, { message: "Authentication required" });
});

test("profile response omits authorizationVersion, disabledAt, __v, and timestamps", async () => {
    const originalFindById = User.findById;
    User.findById = () => queryReturning(profileFixture, []);

    try {
        const res = response();
        await getProfile({ user: { userId: "user-1", _id: "user-1" } }, res);

        assert.equal(res.statusCode, 200);
        assertPublicUserShape(res.body.user, "profile user");
        assert.deepEqual(
            {
                id: res.body.user._id,
                name: res.body.user.name,
                email: res.body.user.email,
                role: res.body.user.role
            },
            {
                id: profileFixture._id,
                name: profileFixture.name,
                email: profileFixture.email,
                role: profileFixture.role
            }
        );
    } finally {
        User.findById = originalFindById;
    }
});

test("admin user list omits authorizationVersion, disabledAt, __v, and timestamps", async () => {
    const users = [
        profileFixture,
        {
            ...profileFixture,
            _id: "user-2",
            name: "Admin User",
            email: "admin@example.test",
            role: "admin",
            disabledAt: undefined,
            authorizationVersion: 5
        }
    ];
    const originalFind = User.find;
    User.find = () => queryReturning(users, []);

    try {
        const res = response();
        await getAllUsers({ user: { userId: "admin-1", _id: "admin-1" } }, res);

        assert.equal(res.statusCode, 200);
        assert.equal(res.body.users.length, users.length);
        res.body.users.forEach((user, index) => {
            assertPublicUserShape(user, `admin list user ${index}`);
        });
        assert.deepEqual(res.body.users.map((user) => user._id), ["user-1", "user-2"]);
        assert.deepEqual(res.body.users.map((user) => user.role), ["user", "admin"]);
    } finally {
        User.find = originalFind;
    }
});

test("user response tests remain database-free", () => {
    assert.equal(mongoose.connection.readyState, 0);
});
