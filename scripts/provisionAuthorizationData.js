
const mongoose = require("mongoose");
const connectDB = require("../config/db");
const { validateMongoUri } = require("../config/runtimeConfig");
const Role = require("../models/Role");
const Permission = require("../models/Permission");
const RolePermission = require("../models/RolePermission");
const {
    PERMISSIONS,
    ROLE_PERMISSION_KEYS
} = require("../services/permissionMatrix");
const {
    assertApprovedApplicationDatabase
} = require("../config/applicationDatabaseTarget");
const {
    normalizeConfirmedHost,
    parseConfiguredMongoTarget
} = require("./ensureFileIndexes");

const ROLE_DETAILS = {
    student: {
        label: "Student",
        description: "Student access limited to explicitly configured permissions."
    },
    lecturer: {
        label: "Lecturer",
        description: "Lecturer permissions remain disabled pending scoped access."
    },
    academic_staff: {
        label: "Academic Staff",
        description: "Academic staff permissions remain disabled pending scoped access."
    },
    system_admin: {
        label: "System Administrator",
        description: "Administrative role defined by the permission matrix."
    }
};

function readFlags(args = process.argv.slice(2)) {
    const flags = {};

    for (let i = 0; i < args.length; i += 1) {
        const key = args[i];

        if (!key.startsWith("--") || i + 1 >= args.length) {
            throw new Error("Invalid command-line arguments.");
        }

        if (Object.hasOwn(flags, key)) {
            throw new Error(`Duplicate flag: ${key}`);
        }

        flags[key] = args[++i];
    }

    const requiredConfirmations = [
        "--database", "--confirm-database",
        "--cluster-host", "--confirm-cluster-host"
    ];

    for (const key of requiredConfirmations) {
        if (!flags[key]) {
            throw new Error(`Missing or incorrect confirmation: ${key}`);
        }
    }

    if (flags["--database"] !== flags["--confirm-database"]) {
        throw new Error("Missing or incorrect confirmation: --database");
    }

    try {
        assertApprovedApplicationDatabase(flags["--database"]);
    } catch (_) {
        throw new Error("Missing or incorrect confirmation: --database");
    }

    if (flags["--cluster-host"] !== flags["--confirm-cluster-host"]) {
        throw new Error("Missing or incorrect confirmation: --cluster-host");
    }

    try {
        normalizeConfirmedHost(flags["--cluster-host"]);
    } catch (_) {
        throw new Error("Missing or incorrect confirmation: --cluster-host");
    }

    return flags;
}

function verifyTarget(flags, configuredUri = process.env.MONGODB_URI) {
    if (typeof configuredUri !== "string" || !configuredUri.trim()) {
        throw new Error("MONGODB_URI is required.");
    }

    validateMongoUri(configuredUri);

    let configuredTarget;
    try {
        configuredTarget = parseConfiguredMongoTarget(configuredUri);
    } catch (_) {
        throw new Error("The configured application MongoDB target could not be verified.");
    }

    const confirmedHost = normalizeConfirmedHost(flags["--cluster-host"]);

    if (configuredTarget.clusterHost !== confirmedHost) {
        throw new Error("MongoDB cluster does not match the confirmed target.");
    }

    if (configuredTarget.databaseName !== flags["--database"]) {
        throw new Error("MongoDB database does not match the confirmed target.");
    }

    assertApprovedApplicationDatabase(configuredTarget.databaseName);
}

function validateDefinitions() {
    const roleKeys = Object.keys(ROLE_PERMISSION_KEYS);
    const permissionKeys = new Set(PERMISSIONS.map(p => p.key));

    if (
        roleKeys.length !== Object.keys(ROLE_DETAILS).length ||
        permissionKeys.size !== PERMISSIONS.length
    ) {
        throw new Error("Role or permission definitions contain duplicates.");
    }

    for (const [roleKey, keys] of Object.entries(ROLE_PERMISSION_KEYS)) {
        if (!ROLE_DETAILS[roleKey]) {
            throw new Error(`Unknown role: ${roleKey}`);
        }

        for (const key of keys) {
            if (!permissionKeys.has(key)) {
                throw new Error(`Unknown permission in matrix: ${key}`);
            }
        }
    }
}

async function provisionWithinTransaction(session) {
    const roleKeys = Object.keys(ROLE_PERMISSION_KEYS);
    const expectedPermissions = new Map(PERMISSIONS.map(p => [p.key, p]));

    const roles = await Role.find({}).session(session).lean();
    const permissions = await Permission.find({}).session(session).lean();
    const mappings = await RolePermission.find({}).session(session).lean();

    const roleByKey = new Map();
    const permissionByKey = new Map();

    for (const role of roles) {
        if (!roleKeys.includes(role.key) || roleByKey.has(role.key)) {
            throw new Error(`Unexpected or duplicate role: ${role.key}`);
        }

        roleByKey.set(role.key, role);
    }

    for (const permission of permissions) {
        const expected = expectedPermissions.get(permission.key);

        if (!expected || permissionByKey.has(permission.key)) {
            throw new Error(`Unexpected or duplicate permission: ${permission.key}`);
        }

        if (
            permission.resource !== expected.resource ||
            permission.action !== expected.action
        ) {
            throw new Error(`Permission conflicts with matrix: ${permission.key}`);
        }

        permissionByKey.set(permission.key, permission);
    }

    const roleIdToKey = new Map(
        [...roleByKey].map(([key, role]) => [String(role._id), key])
    );
    const permissionIdToKey = new Map(
        [...permissionByKey].map(([key, permission]) => [String(permission._id), key])
    );
    const existingPairs = new Set();

    for (const mapping of mappings) {
        const roleKey = roleIdToKey.get(String(mapping.role));
        const permissionKey = permissionIdToKey.get(String(mapping.permission));

        if (!roleKey || !permissionKey) {
            throw new Error("A mapping references a missing role or permission.");
        }

        if (!ROLE_PERMISSION_KEYS[roleKey].includes(permissionKey)) {
            throw new Error(`Unexpected mapping: ${roleKey} / ${permissionKey}`);
        }

        const pair = `${roleKey}:${permissionKey}`;

        if (existingPairs.has(pair)) {
            throw new Error(`Duplicate mapping: ${pair}`);
        }

        existingPairs.add(pair);
    }

    // Create only missing role records.
    for (const key of roleKeys) {
        if (!roleByKey.has(key)) {
            const [created] = await Role.create(
                [{ key, ...ROLE_DETAILS[key] }],
                { session }
            );

            roleByKey.set(key, created.toObject());
            console.log(`Created role: ${key}`);
        }
    }

    // Create only missing permission definitions.
    for (const definition of PERMISSIONS) {
        if (!permissionByKey.has(definition.key)) {
            const [created] = await Permission.create(
                [{
                    ...definition,
                    description: `${definition.resource} ${definition.action} permission`
                }],
                { session }
            );

            permissionByKey.set(definition.key, created.toObject());
            console.log(`Created permission: ${definition.key}`);
        }
    }

    // Create only mappings explicitly allowed by the matrix.
    for (const [roleKey, keys] of Object.entries(ROLE_PERMISSION_KEYS)) {
        for (const permissionKey of keys) {
            const pair = `${roleKey}:${permissionKey}`;

            if (existingPairs.has(pair)) continue;

            const role = roleByKey.get(roleKey);
            const permission = permissionByKey.get(permissionKey);

            if (!role || !permission) {
                throw new Error(`Missing reference for mapping: ${pair}`);
            }

            await RolePermission.create(
                [{ role: role._id, permission: permission._id }],
                { session }
            );

            existingPairs.add(pair);
            console.log(`Created mapping: ${pair}`);
        }
    }

    // Verify all final records within the same transaction.
    const finalRoles = await Role.find({}).session(session).lean();
    const finalPermissions = await Permission.find({}).session(session).lean();
    const finalMappings = await RolePermission.find({}).session(session).lean();

    if (
        finalRoles.length !== roleKeys.length ||
        finalPermissions.length !== PERMISSIONS.length
    ) {
        throw new Error("Final record counts do not match the permission matrix.");
    }

    const finalRoleIds = new Map(finalRoles.map(r => [r.key, String(r._id)]));
    const finalPermissionIds = new Map(
        finalPermissions.map(p => [p.key, String(p._id)])
    );

    const expectedPairs = new Set();

    for (const [roleKey, keys] of Object.entries(ROLE_PERMISSION_KEYS)) {
        for (const permissionKey of keys) {
            expectedPairs.add(
                `${finalRoleIds.get(roleKey)}:${finalPermissionIds.get(permissionKey)}`
            );
        }
    }

    const actualPairs = new Set(
        finalMappings.map(m => `${String(m.role)}:${String(m.permission)}`)
    );

    if (
        actualPairs.size !== expectedPairs.size ||
        [...expectedPairs].some(pair => !actualPairs.has(pair))
    ) {
        throw new Error("Final mappings do not match the permission matrix.");
    }

    return {
        roles: finalRoles.length,
        permissions: finalPermissions.length,
        mappings: finalMappings.length,
        userRoleAssignmentsChanged: false
    };
}

async function main(args = process.argv.slice(2)) {
    const flags = readFlags(args);

    if (process.env.NODE_ENV === "production") {
        throw new Error("Provisioning is blocked in production.");
    }

    if (flags["--execute"] !== "yes") {
        throw new Error("Execution requires the explicit --execute yes flag.");
    }

    verifyTarget(flags);
    validateDefinitions();

    await connectDB();

    const session = await mongoose.startSession();

    try {
        let summary;

        await session.withTransaction(async () => {
            summary = await provisionWithinTransaction(session);
        });

        console.log("Authorization data verified and committed.");
        console.log(JSON.stringify(summary, null, 2));
    } finally {
        await session.endSession();
    }
}

if (require.main === module) {
    main()
        .catch(error => {
            console.error("Provisioning stopped:", error.message);
            process.exitCode = 1;
        })
        .finally(async () => {
            if (mongoose.connection.readyState !== 0) {
                await mongoose.disconnect();
            }
        });
}

module.exports = {
    readFlags,
    verifyTarget,
    validateDefinitions,
    provisionWithinTransaction,
    main
};
