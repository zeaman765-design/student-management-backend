const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const { createPermissionController } = require("../controllers/permissionController");
const { PERMISSIONS } = require("../services/permissionMatrix");
const protect = require("../middleware/authMiddleware");

const response = () => ({
    statusCode: 200,
    body: undefined,
    headers: {},
    set(name, value) {
        this.headers[name] = value;
        return this;
    },
    status(code) {
        this.statusCode = code;
        return this;
    },
    json(body) {
        this.body = body;
        return this;
    }
});

const controllerWith = ({ permissions, readiness = () => true, resolve } = {}) => {
    let calls = 0;
    const controller = createPermissionController({
        readiness,
        permissionService: {
            getEffectivePermissions: async () => {
                calls++;
                if (resolve) return resolve();
                return new Set(permissions || []);
            }
        }
    });
    return { controller, calls: () => calls };
};

test("permissions endpoint returns only sorted canonical keys for the current user", async () => {
    const { controller } = controllerWith({
        permissions: ["students:read:any", "academic_years:read", "students:read:any", "invented:permission"]
    });
    const res = response();

    await controller.getMyPermissions({ user: { _id: "user-1" } }, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { permissions: ["academic_years:read", "students:read:any"] });
    assert.equal(res.headers["Cache-Control"], "no-store");
    assert.equal(Object.keys(res.body).length, 1);
});

test("permissions endpoint ignores the legacy role claim and returns an empty list when nothing is assigned", async () => {
    const { controller } = controllerWith({ permissions: [] });
    const res = response();

    await controller.getMyPermissions({ user: { _id: "user-1", role: "admin" } }, res);

    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { permissions: [] });
});

test("permissions endpoint rejects a request without an authenticated user", async () => {
    const { controller, calls } = controllerWith({ permissions: ["students:create"] });
    const res = response();

    await controller.getMyPermissions({}, res);

    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, { message: "Authentication required" });
    assert.equal(calls(), 0);
    assert.equal(res.headers["Cache-Control"], "no-store");
});

test("permissions endpoint fails closed when authorization readiness is unavailable", async () => {
    const { controller, calls } = controllerWith({ permissions: ["students:create"], readiness: () => false });
    const res = response();

    await controller.getMyPermissions({ user: { _id: "user-1" } }, res);

    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, { message: "Authorization is unavailable" });
    assert.equal(calls(), 0);
});

test("permissions endpoint hides resolver failures behind a generic unavailable response", async () => {
    const { controller } = controllerWith({
        resolve: async () => {
            throw new Error("secret resolver detail");
        }
    });
    const res = response();

    await controller.getMyPermissions({ user: { _id: "user-1" } }, res);

    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, { message: "Authorization is unavailable" });
    assert.equal(JSON.stringify(res.body).includes("secret"), false);
});

test("the auth router exposes the permissions endpoint behind authentication only", () => {
    const authRoute = require("../routes/authRoute");
    const layer = authRoute.stack.find((item) => item.route && item.route.path === "/permissions");

    assert.ok(layer, "GET /permissions must be registered");
    assert.equal(layer.route.methods.get, true);
    const handlers = layer.route.stack.map((item) => item.handle);
    assert.ok(handlers.includes(protect), "the endpoint must use the existing protect middleware");
    assert.equal(handlers.some((handler) => handler.name === "adminOnly"), false);
    assert.equal(handlers.some((handler) => handler.permissionKey || handler.permissionKeys), false,
        "reading your own permissions must not require a separate permission gate");
});

test("permission endpoint tests remain database-free", () => {
    assert.equal(mongoose.connection.readyState, 0);
    assert.equal(PERMISSIONS.some((permission) => permission.key === "invented:permission"), false);
});
