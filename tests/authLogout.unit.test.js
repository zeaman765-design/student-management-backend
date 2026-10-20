const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const { createAuthControllers, logout } = require("../controllers/authControllers");
const protect = require("../middleware/authMiddleware");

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

const controllerWith = (updateOne) => createAuthControllers({
    UserModel: { updateOne }
});

test("logout increments only authorizationVersion for the authenticated user", async () => {
    const calls = [];
    const controller = controllerWith(async (filter, update) => {
        calls.push({ filter, update });
        return { matchedCount: 1 };
    });

    const res = response();
    await controller.logout({ user: { _id: "user-1" } }, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { message: "Logout successful" });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].filter, { _id: "user-1" });
    assert.deepEqual(calls[0].update, { $inc: { authorizationVersion: 1 } });
    assert.deepEqual(Object.keys(calls[0].update), ["$inc"]);
    assert.deepEqual(Object.keys(calls[0].update.$inc), ["authorizationVersion"]);
});

test("logout returns 401 without an authenticated user id and does not update", async () => {
    let calls = 0;
    const controller = controllerWith(async () => { calls++; });

    for (const req of [{}, { user: {} }, { user: null }]) {
        const res = response();
        await controller.logout(req, res);

        assert.equal(res.statusCode, 401);
        assert.deepEqual(res.body, { message: "Authentication required" });
    }

    assert.equal(calls, 0);
});

test("logout returns a generic 503 when the database update fails", async () => {
    const controller = controllerWith(async () => {
        throw new Error("database unavailable and sensitive detail");
    });

    const res = response();
    await controller.logout({ user: { _id: "user-1" } }, res);

    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, { message: "Logout could not be completed" });
    assert.equal(JSON.stringify(res.body).includes("sensitive"), false);
});

test("the auth router wires logout behind the protect middleware", () => {
    const authRoute = require("../routes/authRoute");
    const layer = authRoute.stack.find((item) => item.route && item.route.path === "/logout");

    assert.ok(layer, "POST /logout must be registered");
    assert.equal(layer.route.methods.post, true);
    const handlers = layer.route.stack.map((item) => item.handle);
    assert.ok(handlers.includes(protect));
    assert.ok(handlers.includes(logout));
});

test("logout tests remain database-free", () => {
    assert.equal(mongoose.connection.readyState, 0);
});
