"use strict";

const mongoose = require("mongoose");
const {
    parseConfirmedTarget,
    parseConfiguredMongoTarget,
    normalizeConfirmedHost
} = require("../scripts/ensureFileIndexes");
const {
    assertApprovedApplicationDatabase
} = require("../config/applicationDatabaseTarget");

const MODEL_MODULES = Object.freeze([
    Object.freeze({ modelName: "Student", collectionName: "students", modulePath: "../models/student" }),
    Object.freeze({ modelName: "Role", collectionName: "roles", modulePath: "../models/Role" }),
    Object.freeze({ modelName: "Permission", collectionName: "permissions", modulePath: "../models/Permission" }),
    Object.freeze({ modelName: "RolePermission", collectionName: "rolepermissions", modulePath: "../models/RolePermission" }),
    Object.freeze({ modelName: "UserRole", collectionName: "userroles", modulePath: "../models/UserRole" }),
    Object.freeze({ modelName: "StudentVerification", collectionName: "studentverifications", modulePath: "../models/StudentVerification" }),
    Object.freeze({ modelName: "LecturerInvitation", collectionName: "lecturerinvitations", modulePath: "../models/LecturerInvitation" }),
    Object.freeze({ modelName: "AuditLog", collectionName: "auditlogs", modulePath: "../models/AuditLog" })
]);

// Keep the approved set in one place for the isolated test and application
// setup wrappers. The challenge index remains a separate readiness concern.
const APPROVED_INDEXES = Object.freeze([
    { modelName: "Student", collectionName: "students", name: "student_linked_user_unique", key: { linkedUser: 1 }, options: { unique: true, partialFilterExpression: { linkedUser: { $type: "objectId" } } } },
    { modelName: "Role", collectionName: "roles", name: "role_key_unique", key: { key: 1 }, options: { unique: true } },
    { modelName: "Permission", collectionName: "permissions", name: "permission_key_unique", key: { key: 1 }, options: { unique: true } },
    { modelName: "Permission", collectionName: "permissions", name: "permission_resource_action_unique", key: { resource: 1, action: 1 }, options: { unique: true } },
    { modelName: "RolePermission", collectionName: "rolepermissions", name: "role_permission_pair_unique", key: { role: 1, permission: 1 }, options: { unique: true } },
    { modelName: "UserRole", collectionName: "userroles", name: "one_active_user_role", key: { user: 1, role: 1 }, options: { unique: true, partialFilterExpression: { status: "assigned" } } },
    { modelName: "UserRole", collectionName: "userroles", name: "user_role_status_lookup", key: { user: 1, status: 1 }, options: {} },
    { modelName: "StudentVerification", collectionName: "studentverifications", name: "student_verification_identity_unique", key: { student: 1 }, options: { unique: true } },
    { modelName: "StudentVerification", collectionName: "studentverifications", name: "verification_expiry_lookup", key: { expiresAt: 1 }, options: {} },
    { modelName: "StudentVerification", collectionName: "studentverifications", name: "verification_cooldown_lookup", key: { cooldownUntil: 1 }, options: {} },
    { modelName: "StudentVerification", collectionName: "studentverifications", name: "student_verification_challenge_unique", key: { challengeId: 1 }, options: { unique: true, partialFilterExpression: { challengeId: { $type: "string" } } } },
    { modelName: "LecturerInvitation", collectionName: "lecturerinvitations", name: "lecturer_invitation_digest_unique", key: { tokenDigest: 1 }, options: { unique: true } },
    { modelName: "LecturerInvitation", collectionName: "lecturerinvitations", name: "invitation_email_status_lookup", key: { email: 1, status: 1 }, options: {} },
    { modelName: "LecturerInvitation", collectionName: "lecturerinvitations", name: "invitation_expiry_lookup", key: { expiresAt: 1 }, options: {} },
    { modelName: "AuditLog", collectionName: "auditlogs", name: "audit_time_lookup", key: { occurredAt: -1 }, options: {} },
    { modelName: "AuditLog", collectionName: "auditlogs", name: "audit_actor_time_lookup", key: { actor: 1, occurredAt: -1 }, options: {} },
    { modelName: "AuditLog", collectionName: "auditlogs", name: "audit_subject_time_lookup", key: { targetType: 1, targetId: 1, occurredAt: -1 }, options: {} }
]);

const SIMPLE_COLLATION = Object.freeze({ locale: "simple" });
const INDEX_METADATA_FIELDS = new Set(["name", "key", "ns", "v", "background"]);
const INDEX_BEHAVIOR_OPTIONS = new Set([
    "unique", "sparse", "partialFilterExpression", "collation",
    "expireAfterSeconds", "hidden"
]);
const SCHEMA_OPTION_NAMES = new Set([
    "name", "unique", "sparse", "partialFilterExpression", "collation",
    "expireAfterSeconds", "hidden"
]);

class SecurityIndexSetupError extends Error {
    constructor(message) {
        super(message);
        this.name = "SecurityIndexSetupError";
    }
}

const fail = (message) => { throw new SecurityIndexSetupError(message); };

const stableValue = (value) => {
    if (Array.isArray(value)) return value.map(stableValue);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
        Object.keys(value).sort().map((key) => [key, stableValue(value[key])])
    );
};

const sameValue = (left, right) =>
    JSON.stringify(stableValue(left)) === JSON.stringify(stableValue(right));

const sameOrderedKeys = (left, right) =>
    left && right && typeof left === "object" && typeof right === "object" &&
    !Array.isArray(left) && !Array.isArray(right) &&
    JSON.stringify(Object.entries(left)) === JSON.stringify(Object.entries(right));

const sameFieldSet = (left, right) =>
    left && right && typeof left === "object" && typeof right === "object" &&
    !Array.isArray(left) && !Array.isArray(right) &&
    Object.keys(left).length === Object.keys(right).length &&
    Object.keys(left).every((field) => Object.prototype.hasOwnProperty.call(right, field));

const validateOptionTypes = (options) => {
    for (const name of ["unique", "sparse", "hidden"]) {
        if (options[name] !== undefined && typeof options[name] !== "boolean") {
            fail("An index has a malformed boolean option.");
        }
    }
    if (options.expireAfterSeconds !== undefined &&
        (!Number.isSafeInteger(options.expireAfterSeconds) || options.expireAfterSeconds < 0)) {
        fail("An index has a malformed expiration option.");
    }
    if (options.partialFilterExpression !== undefined &&
        (!options.partialFilterExpression || typeof options.partialFilterExpression !== "object" ||
            Array.isArray(options.partialFilterExpression))) {
        fail("An index has a malformed partial filter.");
    }
    if (options.collation !== undefined &&
        (!options.collation || typeof options.collation !== "object" || Array.isArray(options.collation))) {
        fail("An index has a malformed collation.");
    }
};

const normalizedOption = (options, name) => {
    if (["unique", "sparse", "hidden"].includes(name)) {
        return options[name] === undefined ? false : options[name];
    }
    return options[name] === undefined ? null : stableValue(options[name]);
};

const isSimpleCollation = (collation) =>
    collation === undefined ||
    (collation && typeof collation === "object" && !Array.isArray(collation) &&
        Object.keys(collation).length === 1 && collation.locale === "simple");

const validatePartialFilter = (Model, filter) => {
    if (filter === undefined) return;
    if (!filter || typeof filter !== "object" || Array.isArray(filter)) {
        fail("A schema partial filter has an unsupported structure.");
    }
    for (const [fieldName, condition] of Object.entries(filter)) {
        const path = Model.schema.path(fieldName);
        if (!path) fail("A partial filter references a field missing from its schema.");

        if (condition && typeof condition === "object" && !Array.isArray(condition)) {
            const operators = Object.keys(condition);
            if (operators.length !== 1 || operators[0] !== "$type" ||
                !["objectId", "string"].includes(condition.$type) ||
                (condition.$type === "objectId" && path.instance !== "ObjectId") ||
                (condition.$type === "string" && path.instance !== "String")) {
                fail("A schema partial filter uses an unsupported operator or field type.");
            }
        } else {
            if (path.instance !== "String" || typeof condition !== "string") {
                fail("A schema partial-filter value uses an unsupported equality value.");
            }
            const enumValues = path.enumValues || [];
            if (enumValues.length && !enumValues.includes(condition)) {
                fail("A schema partial-filter value is outside its field enum.");
            }
        }
    }
};

const loadSourceModels = () => MODEL_MODULES.map(({ modelName, collectionName, modulePath }) => {
    const Model = require(modulePath);
    if (Model.modelName !== modelName || Model.collection.name !== collectionName) {
        fail("A security model or collection does not match its approved identity.");
    }
    return Model;
});

const validateSchemaIndexSet = (models) => {
    const byName = new Map(models.map((Model) => [Model.modelName, Model]));
    if (byName.size !== MODEL_MODULES.length || models.length !== MODEL_MODULES.length) {
        fail("Required security models are missing or duplicated.");
    }

    for (const { modelName, collectionName } of MODEL_MODULES) {
        const Model = byName.get(modelName);
        if (!Model || Model.collection.name !== collectionName) {
            fail("A security model or collection does not match its approved identity.");
        }

        const approved = APPROVED_INDEXES.filter((item) => item.modelName === modelName);
        const declarations = Model.schema.indexes();
        if (declarations.length !== approved.length) {
            fail("A model declares an unexpected security index set.");
        }

        for (const expected of approved) {
            const matches = declarations.filter(([, options]) => options?.name === expected.name);
            if (matches.length !== 1) {
                fail("A required security index is missing or duplicated in its model schema.");
            }
            const [key, options] = matches[0];
            if (expected.collectionName !== collectionName ||
                !sameOrderedKeys(key, expected.key) || !options || options.name !== expected.name) {
                fail("A security index model, collection, name, or ordered key differs from its approved definition.");
            }
            if (Object.keys(options).some((name) => !SCHEMA_OPTION_NAMES.has(name))) {
                fail("A security index declares an unsupported behavior option.");
            }
            validateOptionTypes(options);
            validatePartialFilter(Model, options.partialFilterExpression);

            const actualOptions = Object.fromEntries([...INDEX_BEHAVIOR_OPTIONS].map((name) =>
                [name, normalizedOption(options, name)]));
            const expectedOptions = Object.fromEntries([...INDEX_BEHAVIOR_OPTIONS].map((name) =>
                [name, normalizedOption(expected.options, name)]));
            if (!sameValue(actualOptions, expectedOptions)) {
                fail("A security index behavior option differs from its approved definition.");
            }

            for (const [fieldName, direction] of Object.entries(expected.key)) {
                const path = Model.schema.path(fieldName);
                if (!path || ![1, -1].includes(direction) ||
                    !["String", "ObjectId", "Date"].includes(path.instance)) {
                    fail("A security index uses an unsupported schema key type or direction.");
                }
            }
        }
    }

    const expectedIds = APPROVED_INDEXES.map((item) => `${item.modelName}:${item.name}`);
    if (APPROVED_INDEXES.length !== 17 || new Set(expectedIds).size !== 17) {
        fail("The approved security index set is malformed.");
    }
    return APPROVED_INDEXES.map((item) => {
        const Model = byName.get(item.modelName);
        const [key, options] = Model.schema.indexes().find(([, declared]) => declared?.name === item.name);
        return { ...item, Model, key, options: { ...options } };
    });
};

const prepareSecurityIndexSetup = () => {
    const sourceModels = loadSourceModels();
    const expected = validateSchemaIndexSet(sourceModels);
    return { sourceModels, expected };
};

const validateStoredIndexedValues = (Model, definition, record) => {
    for (const fieldName of Object.keys(definition.key)) {
        const path = Model.schema.path(fieldName);
        const value = record[fieldName];
        if (Array.isArray(value)) fail("An indexed array value would produce an unsupported multikey index.");
        if (value === undefined || value === null) {
            if (path.isRequired === true) fail("A required indexed value is missing or null.");
            continue;
        }

        const typeMatches =
            (path.instance === "String" && typeof value === "string") ||
            (path.instance === "ObjectId" && value && typeof value === "object" && value._bsontype === "ObjectId") ||
            (path.instance === "Date" && value instanceof Date && !Number.isNaN(value.getTime()));
        if (!typeMatches) fail("An indexed value does not match its schema type.");
        if (path.instance === "String") {
            if (path.isRequired === true && value.length === 0) {
                fail("A required indexed string is empty.");
            }
            const enumValues = path.enumValues || [];
            if (enumValues.length && !enumValues.includes(value)) {
                fail("An indexed value is outside its schema enum.");
            }
        }
    }
};

const preflightIndexData = async (collection, definition) => {
    const { Model, key, options } = definition;
    const fields = Object.keys(key);
    const projection = { _id: 0, ...Object.fromEntries(fields.map((field) => [field, 1])) };
    const partialFilter = options.partialFilterExpression || {};
    const cursor = collection.find(partialFilter, { projection });
    if (!cursor || typeof cursor[Symbol.asyncIterator] !== "function") {
        fail("An index data preflight could not be performed.");
    }
    for await (const record of cursor) validateStoredIndexedValues(Model, definition, record);

    if (options.unique !== true) return;
    if (options.sparse === true || !isSimpleCollation(options.collation)) {
        fail("Unique-index duplicate semantics cannot be safely verified.");
    }

    const groupKey = {};
    fields.forEach((field, index) => {
        // On non-sparse indexes, missing and null keys both become null.
        // MongoDB $group compares the ordered BSON tuple server-side.
        groupKey[`k${index}`] = { $ifNull: [`$${field}`, null] };
    });
    const pipeline = [
        ...(options.partialFilterExpression ? [{ $match: options.partialFilterExpression }] : []),
        { $group: { _id: groupKey, count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
        { $limit: 1 },
        { $project: { _id: 0, count: 1 } }
    ];
    let duplicateGroups;
    try {
        duplicateGroups = await collection.aggregate(pipeline, { collation: SIMPLE_COLLATION }).toArray();
    } catch (_) {
        fail("A unique-index duplicate preflight could not be completed.");
    }
    if (duplicateGroups.length > 0) fail("Duplicate values prevent safe unique-index creation.");
};

const validateActualIndexList = (indexes) => {
    if (!Array.isArray(indexes)) fail("Existing index descriptions could not be verified.");
    const names = new Set();
    for (const index of indexes) {
        if (!index || typeof index !== "object" || typeof index.name !== "string" || !index.name ||
            !index.key || typeof index.key !== "object" || Array.isArray(index.key) ||
            Object.keys(index.key).length === 0 || names.has(index.name)) {
            fail("Existing index descriptions are malformed or ambiguous.");
        }
        names.add(index.name);
    }
};

const actualOptionsMatch = (actual, expected, collectionCollation) => {
    if (Object.keys(actual).some((name) =>
        !INDEX_METADATA_FIELDS.has(name) && !INDEX_BEHAVIOR_OPTIONS.has(name))) return false;
    try {
        validateOptionTypes(actual);
    } catch (_) {
        return false;
    }
    const actualCollation = actual.collation ?? collectionCollation;
    const expectedCollation = expected.options.collation ?? collectionCollation;
    if (!isSimpleCollation(actualCollation) || !isSimpleCollation(expectedCollation)) return false;
    return [...INDEX_BEHAVIOR_OPTIONS].filter((name) => name !== "collation").every((name) =>
        sameValue(normalizedOption(actual, name), normalizedOption(expected.options, name))
    );
};

const candidateMatches = (actual, expected, collectionCollation) =>
    actual.name === expected.name &&
    sameOrderedKeys(actual.key, expected.key) &&
    actualOptionsMatch(actual, expected, collectionCollation);

const findMissingIndexes = (actualIndexes, expectedIndexes, collectionCollation) => {
    validateActualIndexList(actualIndexes);
    const missing = [];
    for (const expected of expectedIndexes) {
        const candidates = actualIndexes.filter((actual) =>
            actual.name === expected.name || sameFieldSet(actual.key, expected.key)
        );
        const matches = candidates.filter((actual) => candidateMatches(actual, expected, collectionCollation));
        if (candidates.length > 1) fail("Security index candidates are ambiguous or conflicting.");
        if (candidates.length === 1 && matches.length === 1) continue;
        if (candidates.length === 1) fail("An existing index conflicts with an approved security index.");
        missing.push(expected);
    }
    return missing;
};

const verifyIndexes = (actualIndexes, expectedIndexes, collectionCollation) => {
    validateActualIndexList(actualIndexes);
    for (const expected of expectedIndexes) {
        const candidates = actualIndexes.filter((actual) =>
            actual.name === expected.name || sameFieldSet(actual.key, expected.key)
        );
        if (candidates.length !== 1 || !candidateMatches(candidates[0], expected, collectionCollation)) {
            fail("Security indexes could not be verified after setup.");
        }
    }
};

const readCollectionInfo = async (db, collectionName) => {
    let info;
    try {
        info = await db.listCollections({ name: collectionName }, { nameOnly: false }).next();
    } catch (_) {
        fail("A required security collection could not be inspected.");
    }
    if (!info) fail("A required security collection is missing.");
    const collation = info.options?.collation;
    if (!isSimpleCollation(collation)) fail("A collection has an unsupported default collation.");
    return collation;
};

const runSecurityIndexSetup = async (connection, prepared) => {
    if (!connection || !connection.db || typeof connection.model !== "function") {
        fail("A connected MongoDB database is required for security index setup.");
    }
    const { sourceModels, expected } = prepared;
    const connectionModels = new Map();
    for (const descriptor of MODEL_MODULES) {
        const SourceModel = sourceModels.find((Model) => Model.modelName === descriptor.modelName);
        const BoundModel = connection.model(
            descriptor.modelName,
            SourceModel.schema,
            descriptor.collectionName
        );
        if (BoundModel.modelName !== descriptor.modelName ||
            BoundModel.collection.name !== descriptor.collectionName) {
            fail("A connection-bound security model does not match its approved identity.");
        }
        connectionModels.set(descriptor.modelName, BoundModel);
    }

    const collectionNames = [...new Set(expected.map((item) => item.collectionName))];
    const plans = new Map();
    for (const collectionName of collectionNames) {
        const collectionCollation = await readCollectionInfo(connection.db, collectionName);
        const collectionExpected = expected.filter((item) => item.collectionName === collectionName);
        const Model = connectionModels.get(collectionExpected[0].modelName);
        let actualIndexes;
        try {
            actualIndexes = await Model.collection.indexes();
        } catch (_) {
            fail("Existing security indexes could not be inspected.");
        }
        const missing = findMissingIndexes(actualIndexes, collectionExpected, collectionCollation);
        plans.set(collectionName, { Model, collectionExpected, collectionCollation, missing });
    }

    // Finish every collection, index, data, and duplicate preflight before
    // the first index creation.
    for (const definition of expected) {
        const plan = plans.get(definition.collectionName);
        await preflightIndexData(plan.Model.collection, definition);
    }

    for (const [collectionName, plan] of plans) {
        for (const definition of plan.missing) {
            // Preventing concurrent collection drops is an operator duty:
            // index creation can create a collection if it vanishes here.
            await readCollectionInfo(connection.db, collectionName);
            await plan.Model.collection.createIndex(definition.key, {
                ...definition.options,
                name: definition.name
            });
        }
    }

    for (const plan of plans.values()) {
        const actualIndexes = await plan.Model.collection.indexes();
        verifyIndexes(actualIndexes, plan.collectionExpected, plan.collectionCollation);
    }
    return APPROVED_INDEXES.map((item) => item.name);
};

const confirmedTarget = (args, expectedDatabaseName) => {
    let target;
    try {
        target = parseConfirmedTarget(args);
    } catch (_) {
        fail("Matching database and cluster-host confirmation arguments are required.");
    }
    if (target.databaseName !== expectedDatabaseName) {
        fail("The confirmed database does not match the approved setup target.");
    }
    return target;
};

const validateTestSetupTarget = (args, suppliedUri) => {
    const expectedDatabaseName = "astu_batch1_test";
    const target = confirmedTarget(args, expectedDatabaseName);
    let uri;
    try {
        // Load the existing test-only guard lazily. Importing the general
        // setup service must not load test configuration or connect anywhere.
        uri = require("../tests/helpers/testDatabase").validateTestUri();
    } catch (_) {
        fail("The dedicated test MongoDB target could not be validated.");
    }
    if (typeof suppliedUri !== "string" || suppliedUri !== uri) {
        fail("The supplied test target differs from the validated test URI.");
    }

    let parsed;
    let configuredTarget;
    let confirmedHost;
    try {
        parsed = new URL(uri);
        configuredTarget = parseConfiguredMongoTarget(uri);
        confirmedHost = normalizeConfirmedHost(target.clusterHost);
    } catch (_) {
        fail("The dedicated test MongoDB target could not be validated.");
    }
    if (parsed.protocol !== "mongodb+srv:" || parsed.port || parsed.hash !== "" ||
        configuredTarget.databaseName !== expectedDatabaseName ||
        configuredTarget.clusterHost !== confirmedHost) {
        fail("The dedicated test MongoDB target does not match the confirmations.");
    }
    return { databaseName: expectedDatabaseName, uri };
};

const validateApplicationSetupTarget = (args, suppliedUri) => {
    let target;
    try {
        target = parseConfirmedTarget(args);
    } catch (_) {
        fail("Matching database and cluster-host confirmation arguments are required.");
    }
    try {
        assertApprovedApplicationDatabase(target.databaseName);
    } catch (_) {
        fail("The confirmed database does not match the approved setup target.");
    }
    const expectedDatabaseName = target.databaseName;
    const uri = process.env.MONGODB_URI;
    if (typeof uri !== "string" || !uri || typeof suppliedUri !== "string" || suppliedUri !== uri) {
        fail("The configured application MongoDB target could not be validated.");
    }

    let parsed;
    let configuredTarget;
    let confirmedHost;
    try {
        parsed = new URL(uri);
        configuredTarget = parseConfiguredMongoTarget(uri);
        confirmedHost = normalizeConfirmedHost(target.clusterHost);
    } catch (_) {
        fail("The configured application MongoDB target could not be validated.");
    }
    const databaseOverrides = [...parsed.searchParams.keys()]
        .filter((name) => name.toLowerCase() === "dbname");
    if (parsed.hash !== "" || databaseOverrides.length !== 0 ||
        configuredTarget.databaseName !== expectedDatabaseName ||
        configuredTarget.clusterHost !== confirmedHost) {
        fail("The configured application target does not match the confirmations.");
    }
    return { databaseName: expectedDatabaseName, uri };
};

const runValidatedSetup = async ({ uri, databaseName }) => {
    const prepared = prepareSecurityIndexSetup();
    let connection;
    let result;
    let failure;
    try {
        connection = mongoose.createConnection();
        await connection.openUri(uri, { autoIndex: false, autoCreate: false });
        if (connection.name !== databaseName) {
            fail("The connected database does not match the confirmed setup target.");
        }
        result = await runSecurityIndexSetup(connection, prepared);
    } catch (error) {
        failure = error instanceof SecurityIndexSetupError
            ? error
            : new SecurityIndexSetupError("Security index setup failed safely; diagnostic details were withheld.");
    }

    if (connection) {
        try {
            await connection.close();
        } catch (_) {
            if (!failure) failure = new SecurityIndexSetupError("Diagnostic connection cleanup failed.");
        }
    }
    if (failure) throw failure;
    return result;
};

const runTestSecurityIndexSetup = async (args, suppliedUri) => {
    const target = validateTestSetupTarget(args, suppliedUri);
    return runValidatedSetup(target);
};

const runApplicationSecurityIndexSetup = async (args, suppliedUri) => {
    const target = validateApplicationSetupTarget(args, suppliedUri);
    return runValidatedSetup(target);
};

module.exports = {
    MODEL_MODULES,
    APPROVED_INDEXES,
    SecurityIndexSetupError,
    loadSourceModels,
    validateSchemaIndexSet,
    prepareSecurityIndexSetup,
    preflightIndexData,
    findMissingIndexes,
    verifyIndexes,
    runTestSecurityIndexSetup,
    runApplicationSecurityIndexSetup
};
