// Manually invoked operation for User, Class, and Section core required indexes.
// Usage:
// node .\scripts\ensureCoreRequiredIndexes.js --database express_pilot --confirm-database express_pilot --cluster-host "<approved-host>" --confirm-cluster-host "<approved-host>"

"use strict";

const mongoose = require("mongoose");
const {
    validateApplicationDatabaseTarget
} = require("../config/applicationDatabaseTarget");

const CORE_MODEL_MODULES = Object.freeze([
    Object.freeze({ modelName: "User", collectionName: "users", modulePath: "../models/User" }),
    Object.freeze({ modelName: "Class", collectionName: "classes", modulePath: "../models/Class" }),
    Object.freeze({ modelName: "Section", collectionName: "sections", modulePath: "../models/Section" })
]);

const CORE_APPROVED_INDEXES = Object.freeze([
    Object.freeze({
        modelName: "User",
        collectionName: "users",
        name: "email_1",
        key: Object.freeze({ email: 1 }),
        options: Object.freeze({ unique: true })
    }),
    Object.freeze({
        modelName: "Class",
        collectionName: "classes",
        name: "name_1_academicYear_1",
        key: Object.freeze({ name: 1, academicYear: 1 }),
        options: Object.freeze({ unique: true })
    }),
    Object.freeze({
        modelName: "Section",
        collectionName: "sections",
        name: "name_1_class_1",
        key: Object.freeze({ name: 1, class: 1 }),
        options: Object.freeze({ unique: true })
    })
]);

class CoreIndexSetupError extends Error {
    constructor(message) {
        super(message);
        this.name = "CoreIndexSetupError";
    }
}

const fail = (message) => { throw new CoreIndexSetupError(message); };

const loadSourceModels = () => CORE_MODEL_MODULES.map(({ modelName, collectionName, modulePath }) => {
    const Model = require(modulePath);
    if (Model.modelName !== modelName || Model.collection.name !== collectionName) {
        fail("A core model or collection does not match its approved identity.");
    }
    return Model;
});

const assertCollectionExists = async (db, collectionName) => {
    let info;
    try {
        info = await db.listCollections({ name: collectionName }, { nameOnly: false }).next();
    } catch (_) {
        fail("A required core collection could not be inspected.");
    }
    if (!info) fail(`A required core collection is missing: ${collectionName}.`);
    const collation = info.options?.collation;
    if (collation !== undefined && !(collation && typeof collation === "object" &&
        !Array.isArray(collation) && Object.keys(collation).length === 1 && collation.locale === "simple")) {
        fail(`Core collection ${collectionName} has an unsupported default collation.`);
    }
};

const sameKeyFields = (left, right) => {
    if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
    const leftEntries = Object.entries(left);
    const rightEntries = Object.entries(right);
    if (leftEntries.length !== rightEntries.length) return false;
    return leftEntries.every(([k, v], idx) => rightEntries[idx][0] === k && rightEntries[idx][1] === v);
};

const inspectIndexDescriptions = (actualIndexes, expected) => {
    if (!Array.isArray(actualIndexes)) {
        fail("Existing core index descriptions could not be verified.");
    }
    const matching = actualIndexes.find((actual) =>
        actual?.name === expected.name && sameKeyFields(actual?.key, expected.key));

    if (matching) {
        if (Boolean(matching.unique) !== Boolean(expected.options.unique)) {
            fail(`Existing index ${expected.name} has conflicting unique option.`);
        }
        return { exists: true, index: matching };
    }

    // Check for colliding index names with different keys or colliding keys with different names
    const nameCollision = actualIndexes.find((actual) => actual?.name === expected.name);
    if (nameCollision) {
        fail(`An incompatible index named ${expected.name} conflicts with approved key.`);
    }

    const keyCollision = actualIndexes.find((actual) => sameKeyFields(actual?.key, expected.key));
    if (keyCollision) {
        fail(`An incompatible index with matching key conflicts with approved name ${expected.name}.`);
    }

    return { exists: false, index: null };
};

const preflightDataIntegrity = async (collection, expected) => {
    let duplicateCheckPipeline;
    if (expected.modelName === "User") {
        duplicateCheckPipeline = [
            { $match: { email: { $type: "string", $ne: "" } } },
            { $group: { _id: { $toLower: "$email" }, count: { $sum: 1 } } },
            { $match: { count: { $gt: 1 } } },
            { $limit: 1 }
        ];
    } else if (expected.modelName === "Class") {
        duplicateCheckPipeline = [
            { $group: { _id: { name: "$name", academicYear: "$academicYear" }, count: { $sum: 1 } } },
            { $match: { count: { $gt: 1 } } },
            { $limit: 1 }
        ];
    } else if (expected.modelName === "Section") {
        duplicateCheckPipeline = [
            { $group: { _id: { name: "$name", class: "$class" }, count: { $sum: 1 } } },
            { $match: { count: { $gt: 1 } } },
            { $limit: 1 }
        ];
    }

    if (duplicateCheckPipeline) {
        let duplicates;
        try {
            duplicates = await collection.aggregate(duplicateCheckPipeline).toArray();
        } catch (_) {
            fail(`Data preflight duplicate check could not be completed for ${expected.modelName}.`);
        }
        if (duplicates && duplicates.length > 0) {
            fail(`Duplicate data exists in ${expected.collectionName} that prevents creating unique index ${expected.name}.`);
        }
    }
};

const runCoreIndexSetup = async (connection, {
    approvedIndexes = CORE_APPROVED_INDEXES,
    models = loadSourceModels()
} = {}) => {
    if (!connection || !connection.db) {
        fail("A connected MongoDB database is required for core index setup.");
    }

    const modelByName = new Map(models.map((Model) => [Model.modelName, Model]));
    const plans = [];

    for (const definition of approvedIndexes) {
        const SourceModel = modelByName.get(definition.modelName);
        if (!SourceModel) fail(`Model ${definition.modelName} is not recognized.`);

        await assertCollectionExists(connection.db, definition.collectionName);
        const collection = connection.db.collection(definition.collectionName);

        let actualIndexes;
        try {
            actualIndexes = await collection.indexes();
        } catch (_) {
            fail(`Existing indexes for ${definition.collectionName} could not be inspected.`);
        }

        const inspection = inspectIndexDescriptions(actualIndexes, definition);
        if (!inspection.exists) {
            await preflightDataIntegrity(collection, definition);
            plans.push({ definition, collection });
        }
    }

    const created = [];
    for (const { definition, collection } of plans) {
        try {
            await collection.createIndex(definition.key, {
                name: definition.name,
                ...definition.options
            });
            created.push(definition.name);
        } catch (_) {
            fail(`Failed to create core index ${definition.name}.`);
        }
    }

    // Post-creation verification
    for (const definition of approvedIndexes) {
        const collection = connection.db.collection(definition.collectionName);
        const actualIndexes = await collection.indexes();
        const verify = inspectIndexDescriptions(actualIndexes, definition);
        if (!verify.exists) {
            fail(`Core index ${definition.name} could not be verified after setup.`);
        }
    }

    return {
        totalApproved: approvedIndexes.length,
        alreadyExisted: approvedIndexes.length - created.length,
        created
    };
};

const validateTarget = (args, configuredUri = process.env.MONGODB_URI) => {
    try {
        return validateApplicationDatabaseTarget(args, configuredUri);
    } catch (err) {
        fail(err.message || "Target validation failed.");
    }
};

const main = async (args = process.argv.slice(2)) => {
    const validatedTarget = validateTarget(args, process.env.MONGODB_URI);

    require("../config/db");
    const connection = mongoose.createConnection();
    let result;
    let failed = false;

    try {
        await connection.openUri(validatedTarget.uri, {
            autoIndex: false,
            autoCreate: false
        });

        if (connection.name !== validatedTarget.databaseName ||
            connection.db?.databaseName !== validatedTarget.databaseName) {
            fail("The connected database does not match the confirmed application database.");
        }

        result = await runCoreIndexSetup(connection);
    } catch (error) {
        failed = true;
        console.error(error instanceof CoreIndexSetupError
            ? error.message
            : "Core index setup failed safely; diagnostic details were withheld.");
        process.exitCode = 1;
    } finally {
        try {
            await connection.close();
        } catch (_) {
            if (!failed) {
                console.error("Connection cleanup failed after core index setup.");
                process.exitCode = 1;
            }
        }
    }

    if (!failed && result) {
        console.log(`Core required indexes verified (${result.totalApproved} total: ${result.alreadyExisted} existed, ${result.created.length} created).`);
    }
};

if (require.main === module) {
    main().catch(() => {
        console.error("Core index setup failed safely.");
        process.exitCode = 1;
    });
}

module.exports = {
    CORE_MODEL_MODULES,
    CORE_APPROVED_INDEXES,
    CoreIndexSetupError,
    validateTarget,
    runCoreIndexSetup,
    inspectIndexDescriptions,
    preflightDataIntegrity,
    main
};

