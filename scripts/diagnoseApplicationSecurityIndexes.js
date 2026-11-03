"use strict";

// Read-only application index diagnostic.
// Usage from backend:
// node .\scripts\diagnoseApplicationSecurityIndexes.js --database express --confirm-database express --cluster-host <host> --confirm-cluster-host <host>

const mongoose = require("mongoose");
const securityIndexSetup = require("../services/securityIndexSetup");
const applicationSetup = require("./ensureApplicationSecurityIndexes");
const {
    assertApprovedApplicationDatabase
} = require("../config/applicationDatabaseTarget");

const EXPECTED_INDEX_COUNT = 17;
const INDEX_STATUS = Object.freeze({
    MISSING: "missing",
    COMPATIBLE: "compatible",
    CONFLICTING: "conflicting",
    AMBIGUOUS: "ambiguous",
    UNVERIFIABLE: "unable to verify"
});

const isPlainObject = (value) => value !== null && typeof value === "object" &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

const safeErrorClassification = (error) => ({
    errorName: typeof error?.name === "string" && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(error.name)
        ? error.name
        : "UnknownError",
    ...(Number.isSafeInteger(error?.code) ? { code: error.code } : {})
});

const validateDiagnosticTargetUsing = (args, configuredUri, validator) => {
    const target = validator(args, configuredUri);
    assertApprovedApplicationDatabase(target?.databaseName);
    if (!target || target.uri !== configuredUri ||
        typeof target.clusterHost !== "string" || target.clusterHost.length === 0) {
        throw new Error("Application diagnostic target could not be verified");
    }
    return { databaseName: target.databaseName, uri: configuredUri };
};

const validateDiagnosticTarget = (args, configuredUri) =>
    validateDiagnosticTargetUsing(args, configuredUri, applicationSetup.validateApplicationTarget);

const safeIndexName = (name, expectedNames) => {
    if (typeof name !== "string") return "<malformed-index-name>";
    if (expectedNames.has(name) || name === "_id_") return name;
    return "<other-index>";
};

const safeFieldName = (name, expectedFields) =>
    typeof name === "string" && (expectedFields.has(name) || name === "_id")
        ? name
        : "<other-field>";

const summarizePartialFilter = (filter, expectedFields) => {
    if (!isPlainObject(filter)) return { status: "malformed" };
    return {
        status: "present",
        fields: Object.entries(filter).map(([field, condition]) => {
            const summary = { field: safeFieldName(field, expectedFields) };
            if (isPlainObject(condition)) {
                const operators = Object.keys(condition);
                summary.operator = operators.length === 1 && operators[0] === "$type"
                    ? "$type"
                    : "other-or-ambiguous";
                if (summary.operator === "$type" && ["objectId", "string"].includes(condition.$type)) {
                    summary.type = condition.$type;
                }
            } else {
                summary.operator = "equality";
                summary.valueType = condition === null ? "null" : Array.isArray(condition)
                    ? "array"
                    : typeof condition;
            }
            return summary;
        })
    };
};

const summarizeIndex = (index, expectedNames, expectedFields) => {
    if (!isPlainObject(index)) return { name: "<malformed-index>", malformed: true };
    const orderedKeys = isPlainObject(index.key)
        ? Object.entries(index.key).map(([field, direction]) => ({
            field: safeFieldName(field, expectedFields),
            direction: [1, -1, "text", "hashed", "2dsphere", "2d", "geoHaystack"].includes(direction)
                ? direction
                : "<malformed>"
        }))
        : [];
    const options = {
        unique: index.unique === undefined ? false : typeof index.unique === "boolean" ? index.unique : "malformed",
        sparse: index.sparse === undefined ? false : typeof index.sparse === "boolean" ? index.sparse : "malformed",
        partialFilterExpression: index.partialFilterExpression === undefined
            ? "absent"
            : summarizePartialFilter(index.partialFilterExpression, expectedFields),
        collation: index.collation === undefined
            ? "not explicit"
            : isPlainObject(index.collation) && Object.keys(index.collation).length === 1 &&
                index.collation.locale === "simple"
                ? "simple"
                : isPlainObject(index.collation)
                    ? "non-simple or unsupported"
                    : "malformed",
        expireAfterSeconds: index.expireAfterSeconds === undefined
            ? "absent"
            : Number.isSafeInteger(index.expireAfterSeconds) && index.expireAfterSeconds >= 0
                ? index.expireAfterSeconds
                : "malformed",
        hidden: index.hidden === undefined ? false : typeof index.hidden === "boolean" ? index.hidden : "malformed"
    };
    const knownFields = new Set([
        "name", "key", "ns", "v", "background", "unique", "sparse",
        "partialFilterExpression", "collation", "expireAfterSeconds", "hidden"
    ]);
    return {
        name: safeIndexName(index.name, expectedNames),
        orderedKeys,
        options,
        unsupportedOptionCount: Object.keys(index).filter((field) => !knownFields.has(field)).length,
        malformed: typeof index.name !== "string" || !isPlainObject(index.key) || Object.keys(index.key).length === 0
    };
};

const indexCandidates = (actualIndexes, expected) => {
    const fields = Object.keys(expected.key);
    return actualIndexes.filter((actual) => {
        if (!isPlainObject(actual)) return false;
        if (actual.name === expected.name) return true;
        if (!isPlainObject(actual.key) || Object.keys(actual.key).length !== fields.length) return false;
        return fields.every((field) => Object.prototype.hasOwnProperty.call(actual.key, field));
    });
};

const classifyExpectedIndexes = (actualIndexes, expectedIndexes, collation, setupService) => {
    const names = new Set();
    const malformedList = !Array.isArray(actualIndexes) || actualIndexes.some((index) => {
        if (!isPlainObject(index) || typeof index.name !== "string" || !index.name ||
            !isPlainObject(index.key) || Object.keys(index.key).length === 0 || names.has(index.name)) {
            return true;
        }
        names.add(index.name);
        return false;
    });
    if (malformedList) {
        return expectedIndexes.map(({ name }) => ({ name, status: INDEX_STATUS.UNVERIFIABLE }));
    }

    return expectedIndexes.map((expected) => {
        const candidates = indexCandidates(actualIndexes, expected);
        if (candidates.length === 0) return { name: expected.name, status: INDEX_STATUS.MISSING };
        if (candidates.length > 1) return { name: expected.name, status: INDEX_STATUS.AMBIGUOUS };
        try {
            const missing = setupService.findMissingIndexes(actualIndexes, [expected], collation);
            return {
                name: expected.name,
                status: missing.length === 0 ? INDEX_STATUS.COMPATIBLE : INDEX_STATUS.MISSING
            };
        } catch (error) {
            if (error instanceof setupService.SecurityIndexSetupError &&
                error.message === "An existing index conflicts with an approved security index.") {
                return { name: expected.name, status: INDEX_STATUS.CONFLICTING };
            }
            if (error instanceof setupService.SecurityIndexSetupError &&
                error.message === "Security index candidates are ambiguous or conflicting.") {
                return { name: expected.name, status: INDEX_STATUS.AMBIGUOUS };
            }
            return { name: expected.name, status: INDEX_STATUS.UNVERIFIABLE };
        }
    });
};

const inspectCollection = async (db, collectionName, expectedIndexes, dependencies, result) => {
    const expectedNames = new Set(expectedIndexes.map(({ name }) => name));
    const expectedFields = new Set(expectedIndexes.flatMap(({ key }) => Object.keys(key)));
    expectedFields.add("_id");
    const summary = {
        name: collectionName,
        exists: "unable to verify",
        collation: "unable to verify",
        existingIndexes: [],
        expectedIndexes: [],
        dataPreflight: []
    };

    let info;
    try {
        info = await db.listCollections({ name: collectionName }, { nameOnly: false }).next();
    } catch (error) {
        result.diagnostics.push({
            collection: collectionName,
            operation: "listCollections",
            ...safeErrorClassification(error)
        });
        summary.expectedIndexes = expectedIndexes.map(({ name }) => ({ name, status: INDEX_STATUS.UNVERIFIABLE }));
        summary.dataPreflight = expectedIndexes.map(({ name }) => ({ name, status: "unable to verify" }));
        return summary;
    }

    if (!info) {
        summary.exists = false;
        summary.collation = "not applicable: collection missing";
        summary.expectedIndexes = expectedIndexes.map(({ name }) => ({ name, status: INDEX_STATUS.MISSING }));
        summary.dataPreflight = expectedIndexes.map(({ name }) => ({ name, status: "not run: collection missing" }));
        return summary;
    }
    summary.exists = true;

    const collectionCollation = info.options?.collation;
    const simpleCollation = collectionCollation === undefined ||
        (isPlainObject(collectionCollation) && Object.keys(collectionCollation).length === 1 &&
            collectionCollation.locale === "simple");
    summary.collation = simpleCollation ? "simple or default" : "blocker: non-simple or malformed";

    const collection = db.collection(collectionName);
    let actualIndexes;
    try {
        actualIndexes = await collection.indexes();
        if (!Array.isArray(actualIndexes)) throw new TypeError("Invalid index list");
    } catch (error) {
        result.diagnostics.push({
            collection: collectionName,
            operation: "listIndexes",
            ...safeErrorClassification(error)
        });
        summary.expectedIndexes = expectedIndexes.map(({ name }) => ({ name, status: INDEX_STATUS.UNVERIFIABLE }));
        summary.dataPreflight = expectedIndexes.map(({ name }) => ({ name, status: "unable to verify" }));
        return summary;
    }

    summary.existingIndexes = actualIndexes.map((index) => summarizeIndex(index, expectedNames, expectedFields));
    summary.expectedIndexes = classifyExpectedIndexes(
        actualIndexes,
        expectedIndexes,
        collectionCollation,
        dependencies.securityIndexSetup
    );

    for (const definition of expectedIndexes) {
        if (!simpleCollation) {
            summary.dataPreflight.push({ name: definition.name, status: "not run: collation blocker" });
            continue;
        }
        try {
            await dependencies.securityIndexSetup.preflightIndexData(collection, definition);
            summary.dataPreflight.push({ name: definition.name, status: "clear" });
        } catch (error) {
            let status = "unable to verify";
            if (error instanceof dependencies.securityIndexSetup.SecurityIndexSetupError) {
                if (error.message === "Duplicate values prevent safe unique-index creation.") {
                    status = "blocker: duplicate indexed values";
                } else if (/indexed value|indexed string|indexed array/i.test(error.message)) {
                    status = "blocker: invalid indexed values";
                }
            } else {
                result.diagnostics.push({
                    collection: collectionName,
                    operation: "dataPreflight",
                    ...safeErrorClassification(error)
                });
            }
            summary.dataPreflight.push({ name: definition.name, status });
        }
    }

    return summary;
};

const runApplicationSecurityIndexDiagnosticInternal = async ({
    args = [],
    configuredUri,
    dependencies = {}
} = {}) => {
    const deps = {
        mongoose: dependencies.mongoose || mongoose,
        securityIndexSetup: dependencies.securityIndexSetup || securityIndexSetup,
        validateApplicationTarget: dependencies.validateApplicationTarget ||
            applicationSetup.validateApplicationTarget
    };
    const result = {
        status: "incomplete",
        target: { database: "unconfirmed" },
        collections: [],
        diagnostics: []
    };

    let target;
    let prepared;
    try {
        target = validateDiagnosticTargetUsing(args, configuredUri, deps.validateApplicationTarget);
        result.target.database = target.databaseName;
        prepared = deps.securityIndexSetup.prepareSecurityIndexSetup();
        if (!Array.isArray(prepared?.expected) || prepared.expected.length !== EXPECTED_INDEX_COUNT) {
            throw new Error("Unexpected approved index set");
        }
    } catch (error) {
        result.diagnostics.push({ operation: "targetOrSchemaValidation", ...safeErrorClassification(error) });
        return result;
    }

    let connection;
    let connectionFailed = false;
    try {
        connection = deps.mongoose.createConnection();
        await connection.openUri(target.uri, { autoIndex: false, autoCreate: false });
        if (connection.readyState !== 1 || !connection.db || connection.name !== target.databaseName ||
            connection.db.databaseName !== target.databaseName) {
            throw new Error("Connected application database could not be verified");
        }

        const groups = new Map();
        for (const definition of prepared.expected) {
            if (!groups.has(definition.collectionName)) groups.set(definition.collectionName, []);
            groups.get(definition.collectionName).push(definition);
        }
        for (const [collectionName, definitions] of groups) {
            result.collections.push(await inspectCollection(
                connection.db,
                collectionName,
                definitions,
                deps,
                result
            ));
        }
        const hasUnverifiableResults = result.collections.some((collection) =>
            collection.exists === "unable to verify" ||
            collection.collation === "unable to verify" ||
            collection.expectedIndexes.some(({ status }) => status === INDEX_STATUS.UNVERIFIABLE) ||
            collection.dataPreflight.some(({ status }) => status === "unable to verify")
        );
        if (result.diagnostics.length === 0 && !hasUnverifiableResults) {
            result.status = "inspection complete";
        }
    } catch (error) {
        connectionFailed = true;
        result.diagnostics.push({ operation: "connectionOrInspection", ...safeErrorClassification(error) });
    } finally {
        if (connection) {
            try {
                await connection.close();
            } catch (error) {
                connectionFailed = true;
                result.diagnostics.push({ operation: "connectionCleanup", ...safeErrorClassification(error) });
            }
        }
    }

    if (connectionFailed) result.status = "incomplete";
    return result;
};

// Public callers always use the imported application validator and shared,
// schema-checked index definitions. Dependency injection stays private.
const runApplicationSecurityIndexDiagnostic = ({ args = [], configuredUri } = {}) =>
    runApplicationSecurityIndexDiagnosticInternal({ args, configuredUri });

const loadConfiguredApplicationUri = () => {
    // Loads the project's normal environment configuration without opening a connection.
    require("../config/db");
    return process.env.MONGODB_URI;
};

const main = async () => {
    const args = process.argv.slice(2);
    let result;
    try {
        // Reject missing/wrong confirmation flags before loading URI configuration.
        applicationSetup.getConfirmedTarget(args);
        result = await runApplicationSecurityIndexDiagnostic({
            args,
            configuredUri: loadConfiguredApplicationUri()
        });
    } catch (error) {
        result = {
            status: "incomplete",
            target: { database: "unconfirmed" },
            collections: [],
            diagnostics: [{ operation: "diagnostic", ...safeErrorClassification(error) }]
        };
    }
    console.log(JSON.stringify(result, null, 2));
    const hasBlockers = result.collections.some((collection) =>
        collection.exists !== true || collection.collation.startsWith("blocker") ||
        collection.expectedIndexes.some(({ status }) => status !== INDEX_STATUS.COMPATIBLE) ||
        collection.dataPreflight.some(({ status }) => status !== "clear")
    );
    if (result.status !== "inspection complete" || hasBlockers || result.diagnostics.length > 0) {
        process.exitCode = 1;
    }
};

if (require.main === module) {
    main().catch((error) => {
        console.log(JSON.stringify({
            status: "incomplete",
            target: { database: "unconfirmed" },
            collections: [],
            diagnostics: [{ operation: "unhandled", ...safeErrorClassification(error) }]
        }, null, 2));
        process.exitCode = 1;
    });
}

module.exports = {
    validateDiagnosticTarget,
    summarizeIndex,
    classifyExpectedIndexes,
    runApplicationSecurityIndexDiagnostic
};
