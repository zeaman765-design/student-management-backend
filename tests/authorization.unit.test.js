const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const { createProtect } = require("../middleware/authMiddleware");
const { createAuthControllers } = require("../controllers/authControllers");
const { createPermissionService } = require("../services/permissionService");
const { PERMISSIONS, ROLE_PERMISSION_KEYS } = require("../services/permissionMatrix");
const { buildStudentReadFilter } = require("../services/studentRecordAccess");
const { requirePermission, auditSuccessfulMutation } = require("../middleware/permissionMiddleware");
const AuditLog = require("../models/AuditLog");
const readiness = require("../services/securityReadiness");

const response = () => ({ statusCode: 200, body: undefined, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
const queryResult = (rows) => ({ lean: async () => rows });

test("registration ignores submitted roles and preserves the registration response", async () => {
    let created;
    const controllers = createAuthControllers({
        UserModel: { findOne: async () => null, create: async (data) => { created = data; return { ...data, _id: "id-1" }; } },
        bcryptModule: { hash: async () => "hash" }
    });
    const res = response();
    await controllers.register({ body: { name: "Test Student", email: "TEST@example.test", password: "12345678", role: "admin" } }, res);
    assert.equal(created.role, "user");
    assert.deepEqual(Object.keys(res.body), ["message", "user"]);
    assert.deepEqual(res.body.user, { id: "id-1", name: "Test Student", email: "test@example.test", role: "user" });
});

test("login response remains compatible and version claim is added to the token", async () => {
    let claims;
    const user = { _id: "user-1", name: "User", email: "u@example.test", role: "admin", password: "hash" };
    const controllers = createAuthControllers({
        UserModel: { findOne: async () => user },
        bcryptModule: { compare: async () => true },
        jwtModule: { sign: (payload) => { claims = payload; return "signed-token"; } },
        secret: () => "test-secret"
    });
    const res = response();
    await controllers.login({ body: { email: user.email, password: "password" } }, res);
    assert.deepEqual(Object.keys(res.body), ["message", "token", "user"]);
    assert.deepEqual(res.body.user, { id: "user-1", name: "User", email: "u@example.test", role: "admin" });
    assert.equal(claims.authorizationVersion, 0);
    assert.equal(claims.role, "admin", "legacy role remains only as a compatibility claim");
});

test("protect rejects invalid claims, missing/disabled users, and stale authorization versions", async (t) => {
    const userId = "507f1f77bcf86cd799439011";
    const run = async ({ claims, user, verifyError } = {}) => {
        let lookedUp = false;
        const middleware = createProtect({
            jwtModule: { verify: () => { if (verifyError) throw verifyError; return claims; } },
            UserModel: { findById: () => ({ select: async () => { lookedUp = true; return user; } }) }, secret: () => "secret"
        });
        const req = { headers: { authorization: "Bearer token" } }, res = response(); let passed = false;
        await middleware(req, res, () => { passed = true; });
        return { req, res, passed, lookedUp };
    };
    await t.test("invalid token", async () => assert.equal((await run({ verifyError: new Error() })).res.statusCode, 401));
    await t.test("invalid required claim", async () => assert.equal((await run({ claims: { role: "admin" } })).res.statusCode, 401));
    await t.test("malformed user id claim", async () => assert.equal((await run({ claims: { userId: "not-an-id", authorizationVersion: 0 } })).res.statusCode, 401));
    await t.test("missing account", async () => assert.equal((await run({ claims: { userId, authorizationVersion: 0 } })).res.statusCode, 401));
    await t.test("disabled account", async () => assert.equal((await run({ claims: { userId, authorizationVersion: 0 }, user: { disabledAt: new Date() } })).res.statusCode, 401));
    await t.test("stale version", async () => assert.equal((await run({ claims: { userId, authorizationVersion: 2 }, user: { _id: userId, authorizationVersion: 3 } })).res.statusCode, 401));
    await t.test("current account is loaded and legacy token role is not trusted", async () => {
        const result = await run({ claims: { userId, authorizationVersion: 0, role: "admin" }, user: { _id: userId, authorizationVersion: 0, role: "user" } });
        assert.equal(result.passed, true); assert.equal(result.lookedUp, true); assert.equal("role" in result.req.user, false);
    });
});

test("permission service uses current assigned roles and explicit mappings only", async (t) => {
    const roleId = "role-1", permId = "perm-1";
    const fixtures = (assignments, roles, mappings, permissions) => createPermissionService({
        readiness: () => true,
        UserRoleModel: { find: () => queryResult(assignments) },
        RoleModel: { find: (filter) => queryResult(roles.filter((role) => filter.active !== true || role.active === true)) },
        RolePermissionModel: { find: () => queryResult(mappings) },
        PermissionModel: { find: () => queryResult(permissions) },
        StudentModel: { findOne: () => ({ select: () => ({ lean: async () => null }) }) }
    });
    const admin = fixtures([{ role: roleId, status: "assigned" }], [{ _id: roleId, key: "system_admin", active: true }], [{ role: roleId, permission: permId }], [{ _id: permId, key: "students:create" }]);
    await t.test("active assignment and mapping allow", async () => assert.equal(await admin.hasPermission("u", "students:create"), true));
    const revoked = fixtures([{ role: roleId, status: "revoked" }], [{ _id: roleId, key: "system_admin", active: true }], [{ role: roleId, permission: permId }], [{ _id: permId, key: "students:create" }]);
    await t.test("revoked assignment denies", async () => assert.equal(await revoked.hasPermission("u", "students:create"), false));
    const inactive = fixtures([{ role: roleId, status: "assigned" }], [{ _id: roleId, key: "system_admin", active: false }], [{ role: roleId, permission: permId }], [{ _id: permId, key: "students:create" }]);
    await t.test("inactive role denies", async () => assert.equal(await inactive.hasPermission("u", "students:create"), false));
    const noMapping = fixtures([{ role: roleId, status: "assigned" }], [{ _id: roleId, key: "system_admin", active: true }], [], [{ _id: permId, key: "students:create" }]);
    await t.test("missing permission mapping denies", async () => assert.equal(await noMapping.hasPermission("u", "students:create"), false));
    const legacyOnly = fixtures([], [{ _id: roleId, key: "system_admin", active: true }], [], []);
    await t.test("legacy JWT role has no effect", async () => assert.equal(await legacyOnly.hasPermission("u", "users:delete"), false));
    const notReady = createPermissionService({ readiness: () => false });
    await t.test("unprovisioned authorization returns unavailable", async () => assert.rejects(notReady.hasPermission("u", "students:create"), { statusCode: 503 }));
});

test("students need verified links and cannot select another student's record", async () => {
    const query = buildStudentReadFilter({ studentId: "victim", userId: "caller", ownOnly: true });
    assert.deepEqual(query, {
        _id: "victim", linkedUser: "caller",
        identityVerifiedAt: { $type: "date" }, identityVerifiedBy: { $type: "objectId" }
    });
    assert.deepEqual(buildStudentReadFilter({ studentId: "id", ownOnly: false }), { _id: "id" });

    const studentId = new mongoose.Types.ObjectId(), permId = "catalog-permission";
    const studentService = createPermissionService({
        readiness: () => true,
        UserRoleModel: { find: () => queryResult([{ role: "student-role", status: "assigned" }]) },
        RoleModel: { find: (filter) => queryResult([{ _id: "student-role", key: "student", active: true }].filter((role) => filter.active !== true || role.active === true)) },
        RolePermissionModel: { find: () => queryResult([{ role: "student-role", permission: permId }]) },
        PermissionModel: { find: () => queryResult([{ _id: permId, key: "classes:read" }]) },
        StudentModel: { findOne: () => ({ select: () => ({ lean: async () => null }) }) }
    });
    assert.equal(await studentService.hasPermission(studentId, "classes:read"), false, "unlinked/unverified student denied");

    const verifiedStudentService = createPermissionService({
        readiness: () => true,
        UserRoleModel: { find: () => queryResult([{ role: "student-role", status: "assigned" }]) },
        RoleModel: { find: () => queryResult([{ _id: "student-role", key: "student", active: true }]) },
        RolePermissionModel: { find: () => queryResult([{ role: "student-role", permission: permId }]) },
        PermissionModel: { find: () => queryResult([{ _id: permId, key: "classes:read" }]) },
        StudentModel: { findOne: (filter) => ({ select: () => ({ lean: async () => filter.linkedUser === studentId ? { _id: "linked-record" } : null }) }) }
    });
    assert.equal(await verifiedStudentService.hasPermission(studentId, "classes:read"), true, "verified linked student may read permitted catalog data");
});

test("lecturer and academic staff receive no data permission before assignment scope exists", async () => {
    for (const key of ["lecturer", "academic_staff"]) {
        const svc = createPermissionService({
            readiness: () => true,
            UserRoleModel: { find: () => queryResult([{ role: "r", status: "assigned" }]) },
            RoleModel: { find: (filter) => queryResult([{ _id: "r", key, active: true }].filter((role) => filter.active !== true || role.active === true)) },
            RolePermissionModel: { find: () => queryResult([{ role: "r", permission: "p" }]) },
            PermissionModel: { find: () => queryResult([{ _id: "p", key: "classes:read" }]) }
        });
        assert.equal(await svc.hasPermission("u", "classes:read"), false);
    }
    assert.deepEqual(ROLE_PERMISSION_KEYS.lecturer, []);
    assert.deepEqual(ROLE_PERMISSION_KEYS.academic_staff, []);
});

test("upload permission gate is placed before the file-writing middleware", () => {
    const router = require("../routes/userRoute");
    const { preparePrivateStaging, receiveSingleUpload } = require("../middleware/uploadMiddleware");
    const { fileUploadLimiter } = require("../middleware/ratelimiterMiddlware");
    const protect = require("../middleware/authMiddleware");
    const route = router.stack.find((layer) => layer.route && layer.route.path === "/upload").route;
    const handlers = route.stack.map((layer) => layer.handle);
    assert.equal(handlers[0], protect);
    assert.equal(handlers[1].permissionKey, "files:upload:manage");
    assert.equal(handlers[2], fileUploadLimiter);
    assert.equal(handlers[3], preparePrivateStaging);
    assert.equal(handlers[4], receiveSingleUpload);
    assert.ok(handlers.indexOf(preparePrivateStaging) > 1);
    assert.ok(handlers.indexOf(receiveSingleUpload) > handlers.indexOf(preparePrivateStaging));
});

test("audit persistence failure cannot send a successful mutation response", async () => {
    const originalCreate = AuditLog.create;
    AuditLog.create = async () => { throw new Error("offline"); };
    try {
        const wrapped = auditSuccessfulMutation("student.create", "Student")((req, res) => res.status(201).json({ _id: new mongoose.Types.ObjectId() }));
        const req = { user: { _id: new mongoose.Types.ObjectId() }, params: {} };
        const res = response();
        await wrapped(req, res, (error) => { throw error; });
        assert.equal(res.statusCode, 503);
        assert.match(res.body.message, /audit storage/);
    } finally { AuditLog.create = originalCreate; }
});

test("authorization readiness false returns 503 even when the token was labeled admin", async () => {
    const res = response();
    await requirePermission("users:delete")({ user: { _id: "u", role: "admin" } }, res, () => assert.fail("must not pass"));
    assert.equal(res.statusCode, 503);
});

test("legacy role-label controller changes only the legacy field", async () => {
    const User = require("../models/User");
    const UserRole = require("../models/UserRole");
    const controller = require("../controllers/userController").updateUserRole;
    const { auditSuccessfulMutation } = require("../middleware/permissionMiddleware");
    const auditModel = require("../models/AuditLog");
    const targetId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const session = {
        startTransaction() {},
        async abortTransaction() {},
        async commitTransaction() {},
        async endSession() {}
    };
    const originalFindByIdAndUpdate = User.findByIdAndUpdate;
    const originalStartSession = User.db.startSession;
    const originalAuditCreate = auditModel.create;
    const updateRoleMethods = ["create", "insertMany", "updateOne", "updateMany", "findOneAndUpdate",
        "findByIdAndUpdate", "deleteOne", "deleteMany", "findOneAndDelete", "findByIdAndDelete", "bulkWrite"];
    const originalRoleMethods = new Map(updateRoleMethods.map((method) => [method, Object.getOwnPropertyDescriptor(UserRole, method)]));
    const roleMutationCalls = [];
    const auditEvents = [];
    let update;
    let updateOptions;
    User.db.startSession = async () => session;
    User.findByIdAndUpdate = (_id, value, options) => {
        update = value;
        updateOptions = options;
        return { select: async () => ({ _id: targetId, role: value.role }) };
    };
    auditModel.create = async (documents, options) => {
        assert.equal(options.session, session);
        auditEvents.push(...documents);
        return documents;
    };
    for (const method of updateRoleMethods) {
        Object.defineProperty(UserRole, method, {
            configurable: true,
            writable: true,
            value: (...args) => { roleMutationCalls.push([method, args]); }
        });
    }
    try {
        const res = response();
        const req = { body: { role: "admin" }, params: { id: targetId.toString() }, user: { userId: actorId.toString(), _id: actorId } };
        const wrappedController = auditSuccessfulMutation("user.legacy-role-label.update", "User")(controller);
        await wrappedController(req, res, (error) => { throw error; });
        assert.deepEqual(update, { role: "admin" });
        assert.equal(updateOptions.session, session);
        assert.equal("UserRole" in update, false);
        assert.deepEqual(roleMutationCalls, []);
        assert.equal(auditEvents.length, 1);
        assert.equal(auditEvents[0].action, "user.legacy-role-label.update");
        assert.equal(auditEvents[0].targetId, targetId.toHexString());
        assert.equal(res.body.message, "User role updated successfully");
    } finally {
        User.findByIdAndUpdate = originalFindByIdAndUpdate;
        User.db.startSession = originalStartSession;
        auditModel.create = originalAuditCreate;
        for (const [method, descriptor] of originalRoleMethods) {
            if (descriptor) Object.defineProperty(UserRole, method, descriptor);
            else delete UserRole[method];
        }
    }
});

test("authorization readiness requires exact permission definitions and role mappings", async () => {
    const indexModel = {
        modelName: "OfflineIndexFixture",
        schema: { indexes: () => [[{ key: 1 }, { name: "fixture_key" }]] },
        collection: { indexes: async () => [{ name: "fixture_key", key: { key: 1 } }] }
    };
    assert.deepEqual(await readiness.checkSecurityIndexReadiness({ models: [indexModel], connectionReadyState: 1 }), []);

    const roles = Object.keys(ROLE_PERMISSION_KEYS).map((key) => ({ _id: `role-${key}`, key, active: true }));
    const permissions = PERMISSIONS.map((permission) => ({ ...permission, _id: `perm-${permission.key}` }));
    const mappings = Object.entries(ROLE_PERMISSION_KEYS).flatMap(([roleKey, keys]) => keys.map((key) => ({
        role: `role-${roleKey}`, permission: `perm-${key}`
    })));
    const makeModels = (rolePermissionRows) => ({
        RoleModel: { find: () => queryResult(roles) },
        PermissionModel: { find: () => queryResult(permissions) },
        RolePermissionModel: { find: () => queryResult(rolePermissionRows) },
        auditCollectionAvailable: true,
        connectionReadyState: 1
    });
    assert.deepEqual(await readiness.checkSecurityAuthorizationReadiness(makeModels(mappings)), []);
    assert.equal(readiness.isSecurityAuthorizationReady(), true);
    const issues = await readiness.checkSecurityAuthorizationReadiness(makeModels([...mappings, { role: "role-student", permission: "perm-users:delete" }]));
    assert.ok(issues.length);
    assert.equal(readiness.isSecurityAuthorizationReady(), false);
});

test("sensitive API routes require explicit permission checks and none uses legacy adminOnly", () => {
    const routes = ["userRoute", "studentRoute", "academicYearRoute", "classRoute", "sectionRoute", "organizationalUnitRoute", "departmentRoute", "programRoute"];
    for (const routeName of routes) {
        const router = require(`../routes/${routeName}`);
        for (const layer of router.stack.filter((item) => item.route)) {
            const path = layer.route.path;
            const methods = Object.keys(layer.route.methods);
            if (routeName === "userRoute" && path === "/profile") continue;
            const stack = layer.route.stack;
            const hasPermission = stack.some((item) => item.handle.permissionKey || item.handle.permissionKeys);
            assert.equal(hasPermission, true, `${routeName} ${methods} ${path} must have a permission gate`);
            assert.equal(stack.some((item) => item.handle.name === "adminOnly"), false);
        }
    }
});
