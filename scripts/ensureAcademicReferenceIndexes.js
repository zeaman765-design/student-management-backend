// Manually invoked operation for AcademicYear and organizational reference indexes.
// Usage:
// node .\scripts\ensureAcademicReferenceIndexes.js --database express --confirm-database express --cluster-host "<approved-host>" --confirm-cluster-host "<approved-host>"
// Review ACADEMIC_REFERENCE_INDEX_SETUP.md before any database execution.

"use strict";

const mongoose = require("mongoose");
const { getConfirmedTarget, validateApplicationTarget } = require("./ensureApplicationSecurityIndexes");
const {
    MODEL_IDENTITIES,
    checkDataIntegrity,
    getExpectedIndexes,
    inspectIndexDescriptions
} = require("../services/academicReferenceIndexReadiness");

const MODEL_MODULES = Object.freeze([
    Object.freeze({ modelName: "AcademicYear", collectionName: "academicyears", modulePath: "../models/AcademicYear" }),
    Object.freeze({ modelName: "OrganizationalUnit", collectionName: "organizationalunits", modulePath: "../models/OrganizationalUnit" }),
    Object.freeze({ modelName: "Department", collectionName: "departments", modulePath: "../models/Department" }),
    Object.freeze({ modelName: "Program", collectionName: "programs", modulePath: "../models/Program" })
]);

class AcademicReferenceIndexSetupError extends Error {
    constructor(message) {
        super(message);
        this.name = "AcademicReferenceIndexSetupError";
    }
}

const fail = (message) => { throw new AcademicReferenceIndexSetupError(message); };

const loadSourceModels = () => MODEL_MODULES.map(({ modelName, collectionName, modulePath }) => {
    const Model = require(modulePath);
    if (Model.modelName !== modelName || Model.collection.name !== collectionName ||
        MODEL_IDENTITIES[modelName] !== collectionName) {
        fail("An academic reference model or collection does not match its approved identity.");
    }
    return Model;
});

const assertCollectionExists = async (db, collectionName) => {
    let info;
    try {
        info = await db.listCollections({ name: collectionName }, { nameOnly: false }).next();
    } catch (_) {
        fail("A required academic reference collection could not be inspected.");
    }
    if (!info) fail("A required academic reference collection is missing.");
    const collation = info.options?.collation;
    if (collation !== undefined && !(collation && typeof collation === "object" &&
        !Array.isArray(collation) && Object.keys(collation).length === 1 && collation.locale === "simple")) {
        fail("An academic reference collection has an unsupported default collation.");
    }
}

const inspectModelIndexes = async (Model) => {
    let actualIndexes;
    try {
        actualIndexes = await Model.collection.indexes();
    } catch (_) {
        fail("Existing academic reference indexes could not be inspected.");
    }
    const result = inspectIndexDescriptions(Model, actualIndexes);
    const nonMissingIssues = result.issues.length - result.missing.length;
    if (nonMissingIssues > 0) fail("An existing academic reference index is incompatible or ambiguous.");
    return result;
};

const runSetup = async (args = process.argv.slice(2)) => {
    // Validate explicit target confirmation before loading dotenv configuration.
    let confirmedTarget;
    try {
        confirmedTarget = getConfirmedTarget(args);
    } catch (_) {
        fail("Matching approved application database and cluster-host confirmations are required.");
    }

    // config/db.js loads the normal application environment but does not connect.
    require("../config/db");
    let validatedTarget;
    try {
        validatedTarget = validateApplicationTarget(args, process.env.MONGODB_URI);
    } catch (_) {
        fail("The configured application target does not match the confirmed target.");
    }
    if (validatedTarget.databaseName !== confirmedTarget.databaseName ||
        validatedTarget.clusterHost !== confirmedTarget.clusterHost) {
        fail("The configured application target does not match the confirmed target.");
    }

    const sourceModels = loadSourceModels();
    const modelByName = new Map(sourceModels.map((Model) => [Model.modelName, Model]));
    const expected = sourceModels.flatMap((Model) => getExpectedIndexes(Model));
    const expectedIds = expected.map((item) => `${item.modelName}:${item.name}`);
    if (expected.length !== 5 || new Set(expectedIds).size !== 5) {
        fail("The approved academic reference index set is malformed.");
    }

    const connection = mongoose.createConnection();
    let failed = false;
    let verified = false;
    try {
        await connection.openUri(validatedTarget.uri, { autoIndex: false, autoCreate: false });
        if (connection.name !== validatedTarget.databaseName || connection.db?.databaseName !== validatedTarget.databaseName) {
            fail("The connected database does not match the confirmed application database.");
        }

        const boundModels = new Map();
        for (const descriptor of MODEL_MODULES) {
            const SourceModel = modelByName.get(descriptor.modelName);
            const BoundModel = connection.model(descriptor.modelName, SourceModel.schema, descriptor.collectionName);
            if (BoundModel.modelName !== descriptor.modelName || BoundModel.collection.name !== descriptor.collectionName) {
                fail("A connection-bound academic reference model does not match its approved identity.");
            }
            boundModels.set(descriptor.modelName, BoundModel);
        }

        const plans = [];
        // Finish every collection, collation, index, and data check before the
        // first createIndex call. The operator must prevent concurrent writes
        // and collection drops for the duration of setup.
        for (const descriptor of MODEL_MODULES) {
            await assertCollectionExists(connection.db, descriptor.collectionName);
            const Model = boundModels.get(descriptor.modelName);
            const dataResult = await checkDataIntegrity(Model);
            if (dataResult.issues.length > 0) fail("Academic reference data preflight found a blocker or could not be completed.");
            const indexResult = await inspectModelIndexes(Model);
            plans.push({ Model, missing: indexResult.missing });
        }

        for (const plan of plans) {
            for (const definition of plan.missing) {
                // createIndex can create a missing collection if another actor
                // drops it after the preflight. Recheck and keep collection
                // drops blocked during this manually controlled operation.
                await assertCollectionExists(connection.db, plan.Model.collection.name);
                await plan.Model.collection.createIndex(definition.key, {
                    ...definition.options,
                    name: definition.name
                });
            }
        }

        for (const descriptor of MODEL_MODULES) {
            const Model = boundModels.get(descriptor.modelName);
            const result = inspectIndexDescriptions(Model, await Model.collection.indexes());
            if (result.issues.length > 0) fail("Academic reference indexes could not be verified after setup.");
        }
        verified = true;
    } catch (error) {
        failed = true;
        console.error(error instanceof AcademicReferenceIndexSetupError
            ? error.message
            : "Academic reference index setup failed safely; diagnostic details were withheld.");
        process.exitCode = 1;
    } finally {
        try {
            await connection.close();
        } catch (_) {
            failed = true;
            verified = false;
            console.error("Academic reference setup connection cleanup failed.");
            process.exitCode = 1;
        }
    }

    if (verified && !failed) console.log("All five approved academic reference indexes were verified.");
};

if (require.main === module) {
    runSetup().catch(() => {
        console.error("Academic reference index setup failed safely; no diagnostic details are available.");
        process.exitCode = 1;
    });
}
