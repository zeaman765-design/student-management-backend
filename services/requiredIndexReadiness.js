const mongoose = require("mongoose");
const User = require("../models/User");
const Class = require("../models/Class");
const Section = require("../models/Section");
const File = require("../models/File");
const { compareIndexDescriptions } = require("./securityReadiness");

const REQUIRED_INDEX_MODELS = [User, Class, Section, File];
let requiredIndexesReady = false;
let checkGeneration = 0;

const defaultIndexName = (keys) => Object.entries(keys)
    .map(([key, direction]) => `${key}_${direction}`)
    .join("_");

const expectedIndexDescriptions = (Model) => Model.schema.indexes().map(([keys, options]) => [
    keys,
    {
        ...options,
        // MongoDB's default index name is deterministic from the ordered keys.
        name: options.name || defaultIndexName(keys)
    }
]);

// Read-only check. No call here creates, repairs, or changes an index.
const checkRequiredIndexReadiness = async ({
    models = REQUIRED_INDEX_MODELS,
    connectionReadyState = mongoose.connection.readyState
} = {}) => {
    const generation = ++checkGeneration;
    requiredIndexesReady = false;
    const issues = [];

    if (connectionReadyState !== 1) {
        return ["Required index readiness cannot be checked while MongoDB is disconnected."];
    }
    if (!Array.isArray(models) || models.length === 0) {
        return ["Required index readiness needs a non-empty model list."];
    }

    for (const Model of models) {
        const name = typeof Model?.modelName === "string" ? Model.modelName : "Model";
        try {
            if (!Model?.schema || typeof Model.schema.indexes !== "function" ||
                !Model.collection || typeof Model.collection.indexes !== "function") {
                issues.push(`${name} index metadata is unavailable.`);
                continue;
            }
            const [expectedIndexes, actualIndexes] = await Promise.all([
                Promise.resolve().then(() => expectedIndexDescriptions(Model)),
                Model.collection.indexes()
            ]);
            issues.push(...compareIndexDescriptions({
                modelName: name,
                expectedIndexes,
                actualIndexes
            }));
        } catch (_) {
            // Do not expose raw server/driver messages through readiness output.
            issues.push(`${name} indexes could not be verified.`);
        }
    }

    if (generation === checkGeneration) requiredIndexesReady = issues.length === 0;
    return issues;
};

const areRequiredIndexesReady = () => requiredIndexesReady;

module.exports = {
    checkRequiredIndexReadiness,
    areRequiredIndexesReady,
    expectedIndexDescriptions,
    defaultIndexName
};
