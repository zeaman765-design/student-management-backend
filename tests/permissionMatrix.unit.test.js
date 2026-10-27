const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const { PERMISSIONS, ROLE_PERMISSION_KEYS } = require("../services/permissionMatrix");
const readiness = require("../services/securityReadiness");
const { createPermissionService } = require("../services/permissionService");

const NEW_PERMISSION = {
    key: "users:roles:manage",
    resource: "users",
    action: "roles:manage"
};

const queryRows = (rows) => ({ lean: async () => rows });

const indexModel = {
    modelName: "PermissionMatrixReadinessFixture",
    schema: { indexes: () => [[{ key: 1 }, { name: "permission_matrix_fixture" }]] },
    collection: { indexes: async () => [{ name: "permission_matrix_fixture", key: { key: 1 } }] }
};

const ensureSecurityIndexesReady = async () => {
    const issues = await readiness.checkSecurityIndexReadiness({
        models: [indexModel],
        connectionReadyState: 1
    });
    assert.deepEqual(issues, []);
};

const readinessModels = ({
    omitPermission = false,
    inconsistentPermission = false,
    omitMapping = false,
    unexpectedMapping = false,
    omitRole = null,
    inactiveRole = null
} = {}) => {
    let roles = Object.keys(ROLE_PERMISSION_KEYS).map((key) => ({
        _id: `role-${key}`,
        key,
        active: true
    }));
    if (omitRole) {
        roles = roles.filter((role) => role.key !== omitRole);
    }
    if (inactiveRole) {
        roles = roles.map((role) => (
            role.key === inactiveRole ? { ...role, active: false } : role
        ));
    }

    let permissions = PERMISSIONS.map((permission) => ({
        ...permission,
        _id: `perm-${permission.key}`
    }));
    if (omitPermission) {
        permissions = permissions.filter((permission) => permission.key !== NEW_PERMISSION.key);
    }
    if (inconsistentPermission) {
        permissions = permissions.map((permission) => (
            permission.key === NEW_PERMISSION.key
                ? { ...permission, resource: "wrong_resource" }
                : permission
        ));
    }

    let mappings = Object.entries(ROLE_PERMISSION_KEYS).flatMap(([roleKey, keys]) =>
        keys.map((key) => ({
            role: `role-${roleKey}`,
            permission: `perm-${key}`
        }))
    );
    if (omitMapping) {
        mappings = mappings.filter((mapping) => !(
            mapping.role === "role-system_admin" &&
            mapping.permission === `perm-${NEW_PERMISSION.key}`
        ));
    }
    if (unexpectedMapping) {
        mappings.push({
            role: "role-student",
            permission: `perm-${NEW_PERMISSION.key}`
        });
    }

    return {
        RoleModel: { find: () => queryRows(roles) },
        PermissionModel: { find: () => queryRows(permissions) },
        RolePermissionModel: { find: () => queryRows(mappings) },
        auditCollectionAvailable: true,
        connectionReadyState: 1
    };
};

test("the matrix defines users:roles:manage exactly once with canonical metadata", () => {
    const matches = PERMISSIONS.filter((permission) => permission.key === NEW_PERMISSION.key);

    assert.deepEqual(matches, [NEW_PERMISSION]);
    assert.equal(ROLE_PERMISSION_KEYS.system_admin.includes(NEW_PERMISSION.key), true);
    for (const roleKey of ["student", "lecturer", "academic_staff"]) {
        assert.equal(ROLE_PERMISSION_KEYS[roleKey].includes(NEW_PERMISSION.key), false,
            `${roleKey} must not receive ${NEW_PERMISSION.key}`);
    }
});

test("the matrix defines classes:update exactly once with canonical metadata", () => {
    const expected = {
        key: "classes:update",
        resource: "classes",
        action: "update"
    };
    const matches = PERMISSIONS.filter((permission) => permission.key === expected.key);

    assert.deepEqual(matches, [expected]);
    assert.equal(ROLE_PERMISSION_KEYS.system_admin.includes(expected.key), true);
    for (const roleKey of ["student", "lecturer", "academic_staff"]) {
        assert.equal(ROLE_PERMISSION_KEYS[roleKey].includes(expected.key), false,
            `${roleKey} must not receive ${expected.key}`);
    }
});


test("the matrix defines sections:update exactly once with canonical metadata", () => {
    const expected = {
        key: "sections:update",
        resource: "sections",
        action: "update"
    };
    const matches = PERMISSIONS.filter((permission) => permission.key === expected.key);

    assert.deepEqual(matches, [expected]);
    assert.equal(ROLE_PERMISSION_KEYS.system_admin.includes(expected.key), true);
    for (const roleKey of ["student", "lecturer", "academic_staff"]) {
        assert.equal(ROLE_PERMISSION_KEYS[roleKey].includes(expected.key), false,
            roleKey + " must not receive " + expected.key);
    }
});

test("the matrix defines sections:delete exactly once with canonical metadata", () => {
    const expected = {
        key: "sections:delete",
        resource: "sections",
        action: "delete"
    };
    const matches = PERMISSIONS.filter((permission) => permission.key === expected.key);

    assert.deepEqual(matches, [expected]);
    assert.equal(ROLE_PERMISSION_KEYS.system_admin.includes(expected.key), true);
    for (const roleKey of ["student", "lecturer", "academic_staff"]) {
        assert.equal(ROLE_PERMISSION_KEYS[roleKey].includes(expected.key), false,
            roleKey + " must not receive " + expected.key);
    }
});
test("authorization readiness passes with complete permission and mapping data", async () => {
    await ensureSecurityIndexesReady();
    const issues = await readiness.checkSecurityAuthorizationReadiness(readinessModels());

    assert.deepEqual(issues, []);
    assert.equal(readiness.isSecurityAuthorizationReady(), true);
});

test("authorization readiness fails when a required role is missing", async () => {
    await ensureSecurityIndexesReady();
    const issues = await readiness.checkSecurityAuthorizationReadiness(
        readinessModels({ omitRole: "system_admin" })
    );

    assert.ok(issues.some((issue) => issue === "Required role data is unavailable."));
    assert.equal(readiness.isSecurityAuthorizationReady(), false);
});

test("authorization readiness fails when system_admin is inactive", async () => {
    await ensureSecurityIndexesReady();
    const issues = await readiness.checkSecurityAuthorizationReadiness(
        readinessModels({ inactiveRole: "system_admin" })
    );

    assert.ok(issues.some((issue) => issue === "Required role data is inactive."));
    assert.equal(readiness.isSecurityAuthorizationReady(), false);
});

test("authorization readiness fails when another required role is inactive", async () => {
    await ensureSecurityIndexesReady();
    const issues = await readiness.checkSecurityAuthorizationReadiness(
        readinessModels({ inactiveRole: "student" })
    );

    assert.ok(issues.some((issue) => issue === "Required role data is inactive."));
    assert.equal(readiness.isSecurityAuthorizationReady(), false);
});

test("authorization readiness fails when the new permission record is missing", async () => {
    await ensureSecurityIndexesReady();
    const issues = await readiness.checkSecurityAuthorizationReadiness(
        readinessModels({ omitPermission: true })
    );

    assert.ok(issues.some((issue) => issue.includes("Required permission data")));
    assert.equal(readiness.isSecurityAuthorizationReady(), false);
});

test("authorization readiness fails when the new permission metadata is inconsistent", async () => {
    await ensureSecurityIndexesReady();
    const issues = await readiness.checkSecurityAuthorizationReadiness(
        readinessModels({ inconsistentPermission: true })
    );

    assert.ok(issues.some((issue) => issue.includes("Required permission data")));
    assert.equal(readiness.isSecurityAuthorizationReady(), false);
});

test("authorization readiness fails when the system-admin mapping is missing", async () => {
    await ensureSecurityIndexesReady();
    const issues = await readiness.checkSecurityAuthorizationReadiness(
        readinessModels({ omitMapping: true })
    );

    assert.ok(issues.some((issue) => issue.includes("Required role-permission data")));
    assert.equal(readiness.isSecurityAuthorizationReady(), false);
});

test("authorization readiness fails on an unexpected non-admin mapping", async () => {
    await ensureSecurityIndexesReady();
    const issues = await readiness.checkSecurityAuthorizationReadiness(
        readinessModels({ unexpectedMapping: true })
    );

    assert.ok(issues.some((issue) => issue.includes("Unexpected role-permission data")));
    assert.equal(readiness.isSecurityAuthorizationReady(), false);
});

const permissionServiceForRole = (roleKey) => {
    const role = { _id: `role-${roleKey}`, key: roleKey, active: true };
    const permissions = PERMISSIONS.map((permission) => ({
        ...permission,
        _id: `perm-${permission.key}`
    }));
    // Include every mapping in the fake database to prove the code matrix, not
    // the stub data, is what excludes the permission from other roles.
    const mappings = PERMISSIONS.map((permission) => ({
        role: role._id,
        permission: `perm-${permission.key}`
    }));

    return createPermissionService({
        readiness: () => true,
        UserRoleModel: { find: () => queryRows([{ role: role._id, status: "assigned" }]) },
        RoleModel: { find: () => queryRows([role]) },
        RolePermissionModel: { find: () => queryRows(mappings) },
        PermissionModel: { find: () => queryRows(permissions) }
    });
};

test("users:roles:manage resolves for system-admin and not for other roles", async () => {
    for (const roleKey of ["system_admin", "student", "lecturer", "academic_staff"]) {
        const service = permissionServiceForRole(roleKey);
        const allowed = await service.hasPermission(`${roleKey}-user`, NEW_PERMISSION.key);

        assert.equal(
            allowed,
            roleKey === "system_admin",
            `${roleKey} permission result must match the role matrix`
        );
    }
});

test("permission matrix tests remain database-free", () => {
    assert.equal(mongoose.connection.readyState, 0);
});
