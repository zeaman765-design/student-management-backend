const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const { createPermissionService } = require("../services/permissionService");
const { PERMISSIONS, ROLE_PERMISSION_KEYS } = require("../services/permissionMatrix");

const queryResult = (rows) => ({ lean: async () => rows });

const sessionQuery = (rows, sessions, { selectable = false } = {}) => {
    const query = {
        session(session) {
            sessions.push(session);
            return query;
        },
        lean: async () => rows
    };
    if (selectable) query.select = () => query;
    return query;
};

const recordingService = (sessions, { studentLinked = true } = {}) => {
    const role = { _id: "student-role", key: "student", active: true };
    const keys = ROLE_PERMISSION_KEYS.student;
    const permissions = PERMISSIONS
        .filter((permission) => keys.includes(permission.key))
        .map((permission) => ({ ...permission, _id: `perm-${permission.key}` }));
    const mappings = keys.map((key) => ({ role: role._id, permission: `perm-${key}` }));

    return createPermissionService({
        readiness: () => true,
        UserRoleModel: {
            find: () => sessionQuery([{ role: role._id, status: "assigned" }], sessions)
        },
        RoleModel: { find: () => sessionQuery([role], sessions) },
        RolePermissionModel: { find: () => sessionQuery(mappings, sessions) },
        PermissionModel: { find: () => sessionQuery(permissions, sessions) },
        StudentModel: {
            findOne: () => sessionQuery(
                studentLinked ? { _id: "linked-student" } : null,
                sessions,
                { selectable: true }
            )
        }
    });
};


const serviceFor = ({ roleKey, assignments, studentLinked = false, roleActive = true, includeAllKeys = true }) => {
    const keys = ROLE_PERMISSION_KEYS[roleKey] || [];
    const role = { _id: `${roleKey}-role`, key: roleKey, active: roleActive };
    const permissions = PERMISSIONS
        .filter((permission) => includeAllKeys || keys.includes(permission.key))
        .map((permission) => ({ ...permission, _id: `perm-${permission.key}` }));
    const mappings = keys.map((key) => ({ role: role._id, permission: `perm-${key}` }));

    return createPermissionService({
        readiness: () => true,
        UserRoleModel: { find: () => queryResult(assignments.map((status) => ({ role: role._id, status }))) },
        RoleModel: { find: () => queryResult(roleActive ? [role] : []) },
        RolePermissionModel: { find: () => queryResult(mappings) },
        PermissionModel: { find: () => queryResult(permissions) },
        StudentModel: {
            findOne: () => ({
                select: () => ({ lean: async () => (studentLinked ? { _id: "linked-student" } : null) })
            })
        }
    });
};

const assertParity = async (service, userId) => {
    const effective = [...(await service.getEffectivePermissions(userId))].sort();
    const confirmed = [];
    for (const permission of PERMISSIONS) {
        if (await service.hasPermission(userId, permission.key)) confirmed.push(permission.key);
    }
    assert.deepEqual(effective, confirmed.sort(),
        "getEffectivePermissions must match hasPermission for every canonical key");
    return effective;
};

test("system administrators receive every effective permission and match hasPermission", async () => {
    const service = serviceFor({ roleKey: "system_admin", assignments: ["assigned"] });
    const effective = await assertParity(service, "admin-user");

    assert.deepEqual(effective, PERMISSIONS.map((permission) => permission.key).sort());
});

test("verified students receive catalog read keys and match hasPermission", async () => {
    const service = serviceFor({ roleKey: "student", assignments: ["assigned"], studentLinked: true });
    const effective = await assertParity(service, "student-user");

    assert.deepEqual(effective, [...ROLE_PERMISSION_KEYS.student].sort());
    assert.ok(effective.includes("academic_years:read"));
});

test("unverified students receive no effective permissions and match hasPermission", async () => {
    const service = serviceFor({ roleKey: "student", assignments: ["assigned"], studentLinked: false });
    const effective = await assertParity(service, "student-user");

    assert.deepEqual(effective, []);
});

test("lecturer and academic-staff assignments yield no effective data permissions", async () => {
    for (const roleKey of ["lecturer", "academic_staff"]) {
        const service = serviceFor({ roleKey, assignments: ["assigned"] });
        const effective = await assertParity(service, `${roleKey}-user`);
        assert.deepEqual(effective, [], `${roleKey} has no scope model yet`);
    }
});

test("revoked assignments and inactive roles yield no effective permissions", async () => {
    const revoked = serviceFor({ roleKey: "system_admin", assignments: ["revoked"] });
    assert.deepEqual(await assertParity(revoked, "revoked-user"), []);

    const inactive = serviceFor({ roleKey: "system_admin", assignments: ["assigned"], roleActive: false });
    assert.deepEqual(await assertParity(inactive, "inactive-user"), []);
});

test("effective permissions preserve assignment-scoped staff denial rules", async () => {
    // A hypothetical mapping outside ROLE_PERMISSION_KEYS is filtered by resolve,
    // but the shared scoping gate must also deny data keys for scoped staff.
    const service = serviceFor({ roleKey: "academic_staff", assignments: ["assigned"] });
    const effective = await service.getEffectivePermissions("staff-user");

    assert.equal(effective.has("students:create"), false);
    assert.equal(effective.has("classes:read"), false);
});

test("effective permission resolution fails closed when authorization is not ready", async () => {
    const service = createPermissionService({ readiness: () => false });

    await assert.rejects(service.getEffectivePermissions("user-1"), { statusCode: 503 });
    assert.equal(mongoose.connection.readyState, 0);
});

test("resolve forwards the session to every role and permission query it uses", async () => {
    const session = { id: "transaction-session" };
    const sessions = [];
    const service = recordingService(sessions);

    const context = await service.resolve("student-user", { session });

    assert.deepEqual(context.roleKeys, ["student"]);
    assert.deepEqual([...context.permissions].sort(), [...ROLE_PERMISSION_KEYS.student].sort());
    assert.equal(sessions.length, 4, "UserRole, Role, RolePermission, and Permission queries");
    for (const recorded of sessions) assert.equal(recorded, session);
});

test("hasPermission forwards the session through resolution and the student-link query", async () => {
    const session = { id: "transaction-session" };
    const sessions = [];
    const service = recordingService(sessions);

    const allowed = await service.hasPermission("student-user", "classes:read", { session });

    assert.equal(allowed, true);
    assert.equal(sessions.length, 5, "four resolution queries plus the verified-student lookup");
    for (const recorded of sessions) assert.equal(recorded, session);
});

test("getEffectivePermissions forwards the session through every query", async () => {
    const session = { id: "transaction-session" };
    const sessions = [];
    const service = recordingService(sessions);

    const effective = await service.getEffectivePermissions("student-user", { session });

    assert.deepEqual([...effective].sort(), [...ROLE_PERMISSION_KEYS.student].sort());
    assert.equal(sessions.length, 5);
    for (const recorded of sessions) assert.equal(recorded, session);
});

test("calls without a session do not invoke query.session and keep the same result shape", async () => {
    const sessions = [];
    const service = recordingService(sessions);

    const effective = await service.getEffectivePermissions("student-user");

    assert.deepEqual([...effective].sort(), [...ROLE_PERMISSION_KEYS.student].sort());
    assert.equal(sessions.length, 0);
    assert.equal(await service.hasPermission("student-user", "classes:read"), true);
    assert.equal(sessions.length, 0);
});
