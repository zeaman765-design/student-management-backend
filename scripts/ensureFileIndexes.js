const EXPECTED_INDEXES = Object.freeze([
    Object.freeze({
        key: Object.freeze({ storageKey: 1 }),
        options: Object.freeze({ unique: true, name: "file_storage_key_unique" })
    }),
    Object.freeze({
        key: Object.freeze({ owner: 1, createdAt: -1 }),
        options: Object.freeze({ name: "file_owner_created_lookup" })
    })
]);

const KEY_PATTERN = /^[a-f0-9]{64}$/;
const INDEX_OPTION_NAMES = ["unique", "sparse", "partialFilterExpression", "collation", "expireAfterSeconds", "hidden"];
const SERVER_INDEX_METADATA = new Set(["name", "key", "v", "ns"]);
const BOOLEAN_INDEX_OPTIONS = new Set(["unique", "sparse", "hidden"]);

class FileIndexSetupError extends Error {
    constructor(message, targetMatches) {
        super(message);
        this.name = "FileIndexSetupError";
        if (targetMatches && typeof targetMatches.databaseNameMatches === "boolean" &&
            typeof targetMatches.clusterHostMatches === "boolean") {
            this.targetMatches = {
                databaseNameMatches: targetMatches.databaseNameMatches,
                clusterHostMatches: targetMatches.clusterHostMatches
            };
        }
    }
}

// Diagnostics are deliberately selected from fixed messages. Driver error
// messages can contain connection details, hostnames, or other sensitive data.
const safeSetupDiagnostic = (error) => {
    if (error instanceof FileIndexSetupError) {
        const message = error.message;
        let category = "SETUP_VALIDATION";
        if (/target|database|cluster host|MongoDB must be connected/i.test(message)) {
            category = "TARGET_OR_CONNECTION_CHECK";
        } else if (/storage.key|storage key/i.test(message)) {
            category = "STORAGE_KEY_PREFLIGHT";
        } else if (/index/i.test(message)) {
            category = "INDEX_SETUP";
        }
        return {
            category,
            message,
            ...(error.targetMatches ? error.targetMatches : {})
        };
    }

    const code = Number.isInteger(error?.code) ? error.code : undefined;
    if (code === 11000) {
        return { category: "DUPLICATE_KEY", message: "A uniqueness constraint prevented index setup." };
    }
    if (code === 85 || code === 86) {
        return { category: "INDEX_CONFLICT", message: "An existing index conflicts with the approved definition." };
    }
    const errorName = typeof error?.name === "string" ? error.name : "";
    if (["MongoServerSelectionError", "MongoNetworkError", "MongoNetworkTimeoutError"].includes(errorName)) {
        return { category: "DATABASE_UNAVAILABLE", message: "MongoDB connection or server selection failed." };
    }
    if (errorName === "MongoServerError" && code === 18) {
        return { category: "DATABASE_AUTHENTICATION", message: "MongoDB rejected the configured credentials." };
    }
    return { category: "UNEXPECTED_FAILURE", message: "Unexpected setup failure; diagnostic details were withheld." };
};

const sameOrderedKeys = (left, right) => left && right &&
    JSON.stringify(Object.entries(left)) === JSON.stringify(Object.entries(right));

const stableValue = (value) => {
    if (Array.isArray(value)) return value.map(stableValue);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
};

const normalizedOption = (source, key) => {
    if (BOOLEAN_INDEX_OPTIONS.has(key)) return source[key] === undefined ? false : source[key];
    return source[key] === undefined ? null : stableValue(source[key]);
};

const exactIndexMatch = (actual, expected) => {
    if (!actual || typeof actual !== "object" || actual.name !== expected.options.name ||
        !sameOrderedKeys(actual.key, expected.key)) return false;
    if (Object.keys(actual).some((key) => !SERVER_INDEX_METADATA.has(key) && !INDEX_OPTION_NAMES.includes(key))) {
        return false;
    }
    return INDEX_OPTION_NAMES.every((name) => {
        const left = normalizedOption(actual, name);
        const right = normalizedOption(expected.options, name);
        return JSON.stringify(left) === JSON.stringify(right);
    });
};

const sameKeyFields = (actualKeys, expectedKeys) => actualKeys && typeof actualKeys === "object" &&
    Object.keys(expectedKeys).every((key) => Object.prototype.hasOwnProperty.call(actualKeys, key));

const normalizeConfirmedHost = (host) => {
    if (typeof host !== "string" || !host || host.trim() !== host || host.includes("@")) {
        throw new FileIndexSetupError("An explicit valid cluster host confirmation is required.");
    }
    let parsed;
    try {
        parsed = new URL(`mongodb://${host}/`);
    } catch (_) {
        throw new FileIndexSetupError("Cluster host confirmation is invalid.");
    }
    if (!parsed.hostname || parsed.hostname.includes(",") || parsed.username || parsed.password ||
        parsed.pathname !== "/" || parsed.search || parsed.hash) {
        throw new FileIndexSetupError("Cluster host confirmation is invalid.");
    }
    return `${parsed.hostname.toLowerCase().replace(/\.$/, "")}${parsed.port ? `:${parsed.port}` : ""}`;
};

const parseConfiguredMongoTarget = (uri) => {
    if (typeof uri !== "string" || !uri) {
        throw new FileIndexSetupError("Configured MongoDB target could not be verified.");
    }
    let parsed;
    try {
        parsed = new URL(uri);
    } catch (_) {
        throw new FileIndexSetupError("Configured MongoDB target could not be verified.");
    }
    const databaseOverrides = [...parsed.searchParams.keys()]
        .filter((name) => name.toLowerCase() === "dbname");
    if (!["mongodb:", "mongodb+srv:"].includes(parsed.protocol) || !parsed.hostname ||
        parsed.hostname.includes(",") || (parsed.protocol === "mongodb+srv:" && parsed.port) ||
        databaseOverrides.length !== 0) {
        throw new FileIndexSetupError("Configured MongoDB target could not be verified.");
    }
    let databaseName;
    try {
        databaseName = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
    } catch (_) {
        throw new FileIndexSetupError("Configured MongoDB target could not be verified.");
    }
    if (!/^[A-Za-z0-9_-]{1,63}$/.test(databaseName)) {
        throw new FileIndexSetupError("Configured MongoDB target could not be verified.");
    }
    const host = `${parsed.hostname.toLowerCase().replace(/\.$/, "")}${parsed.port ? `:${parsed.port}` : ""}`;
    return { databaseName, clusterHost: host };
};

const compareConfiguredMongoTarget = ({ configuredMongoUri, confirmedDatabaseName, confirmedClusterHost }) => {
    const configuredTarget = parseConfiguredMongoTarget(configuredMongoUri);
    const confirmedHost = normalizeConfirmedHost(confirmedClusterHost);
    return {
        databaseNameMatches: configuredTarget.databaseName === confirmedDatabaseName,
        clusterHostMatches: configuredTarget.clusterHost === confirmedHost
    };
};

const validateSchemaDeclarations = (FileModel) => {
    if (!FileModel?.schema || typeof FileModel.schema.indexes !== "function") {
        throw new FileIndexSetupError("File index setup requires the File model schema.");
    }
    const declared = FileModel.schema.indexes();
    for (const expected of EXPECTED_INDEXES) {
        const match = declared.find(([, options]) => options?.name === expected.options.name);
        if (!match || !sameOrderedKeys(match[0], expected.key) ||
            !exactIndexMatch({ name: match[1].name, key: match[0], ...match[1] }, expected)) {
            throw new FileIndexSetupError("File index setup definitions do not match the approved File schema.");
        }
    }
};

const validateTarget = ({ FileModel, confirmedDatabaseName, confirmedClusterHost, configuredMongoUri }) => {
    if (typeof confirmedDatabaseName !== "string" ||
        !/^[A-Za-z0-9_-]{1,63}$/.test(confirmedDatabaseName)) {
        throw new FileIndexSetupError("An explicit valid database target is required.");
    }
    try {
        const { assertApprovedApplicationDatabase } = require("../config/applicationDatabaseTarget");
        assertApprovedApplicationDatabase(confirmedDatabaseName);
    } catch (err) {
        throw new FileIndexSetupError(err.message);
    }
    const targetMatches = compareConfiguredMongoTarget({ configuredMongoUri, confirmedDatabaseName, confirmedClusterHost });
    if (!targetMatches.databaseNameMatches || !targetMatches.clusterHostMatches) {
        throw new FileIndexSetupError("Configured MongoDB target does not match the explicitly confirmed target.", targetMatches);
    }
    const connection = FileModel?.db;
    if (!connection || connection.readyState !== 1) {
        throw new FileIndexSetupError("MongoDB must be connected before File index setup.");
    }
    if (connection.name !== confirmedDatabaseName) {
        throw new FileIndexSetupError("Connected database does not match the confirmed target.");
    }
    if (!FileModel.collection || typeof FileModel.collection.indexes !== "function" ||
        typeof FileModel.collection.find !== "function" ||
        typeof FileModel.collection.createIndex !== "function") {
        throw new FileIndexSetupError("File collection index operations are unavailable.");
    }
}

const checkStorageKeys = async (collection) => {
    let invalidCount = 0;
    let duplicateCount = 0;
    const seen = new Set();
    const cursor = collection.find({}, { projection: { _id: 0, storageKey: 1 } });
    if (!cursor || typeof cursor[Symbol.asyncIterator] !== "function") {
        throw new FileIndexSetupError("File storage-key preflight is unavailable.");
    }
    for await (const record of cursor) {
        const key = record?.storageKey;
        if (typeof key !== "string" || !KEY_PATTERN.test(key)) {
            invalidCount += 1;
            continue;
        }
        if (seen.has(key)) duplicateCount += 1;
        else seen.add(key);
    }
    if (invalidCount > 0 || duplicateCount > 0) {
        throw new FileIndexSetupError(
            `File index setup stopped: ${invalidCount} invalid storage keys and ${duplicateCount} duplicate storage keys were found.`
        );
    }
};

const findConflictsAndMissing = (actualIndexes) => {
    if (!Array.isArray(actualIndexes)) {
        throw new FileIndexSetupError("Existing File indexes could not be verified.");
    }
    const names = new Set();
    for (const actual of actualIndexes) {
        if (!actual || typeof actual !== "object" || typeof actual.name !== "string" || !actual.name ||
            !actual.key || typeof actual.key !== "object" || Array.isArray(actual.key) ||
            Object.keys(actual.key).length === 0 || names.has(actual.name)) {
            throw new FileIndexSetupError("Existing File index descriptions are malformed or ambiguous.");
        }
        names.add(actual.name);
    }
    const missing = [];
    for (const expected of EXPECTED_INDEXES) {
        const candidates = actualIndexes.filter((actual) =>
            actual?.name === expected.options.name || sameKeyFields(actual?.key, expected.key));
     if (candidates.length > 1) {
    throw new FileIndexSetupError(
        "Multiple File index candidates are ambiguous or conflicting."
    );
}

if (candidates.length === 1) {
    if (!exactIndexMatch(candidates[0], expected)) {
        throw new FileIndexSetupError(
            "An incompatible File index conflicts with an approved definition."
        );
    }

    continue;
}
        missing.push(expected);
    }
    return missing;
};

const ensureFileIndexes = async ({
    FileModel,
    confirmedDatabaseName,
    confirmedClusterHost,
    configuredMongoUri
} = {}) => {
    validateTarget({ FileModel, confirmedDatabaseName, confirmedClusterHost, configuredMongoUri });
    validateSchemaDeclarations(FileModel);

    let existing;
    try {
        existing = await FileModel.collection.indexes();
    } catch (_) {
        throw new FileIndexSetupError("Existing File indexes could not be verified.");
    }
    const missing = findConflictsAndMissing(existing);

    // Recheck all existing records immediately before attempting any index write.
    await checkStorageKeys(FileModel.collection);

    try {
        for (const definition of missing) {
            await FileModel.collection.createIndex(definition.key, definition.options);
        }
    } catch (_) {
        // Do not surface database details or attempt to drop/repair an index.
        throw new FileIndexSetupError("File index setup could not complete safely.");
    }

    let verified;
    try {
        verified = await FileModel.collection.indexes();
    } catch (_) {
        throw new FileIndexSetupError("File indexes could not be verified after setup.");
    }
    for (const expected of EXPECTED_INDEXES) {
        if (!verified.some((actual) => exactIndexMatch(actual, expected))) {
            throw new FileIndexSetupError("File indexes do not match the approved definitions after setup.");
        }
    }
    return EXPECTED_INDEXES.map(({ options }) => options.name);
};

const parseConfirmedTarget = (args) => {
    const values = {};
    const acceptedFlags = new Set(["--database", "--confirm-database", "--cluster-host", "--confirm-cluster-host"]);
    for (let index = 0; index < args.length; index += 1) {
        const flag = args[index];
        if (!acceptedFlags.has(flag) || values[flag] !== undefined ||
            typeof args[index + 1] !== "string" || args[index + 1].startsWith("--")) {
            throw new FileIndexSetupError("Supply matching database and cluster-host confirmation arguments.");
        }
        values[flag] = args[++index];
    }
    const target = values["--database"];
    const confirmation = values["--confirm-database"];
    if (!target || target !== confirmation || !/^[A-Za-z0-9_-]{1,63}$/.test(target)) {
        throw new FileIndexSetupError("Database target confirmation is missing or does not match.");
    }
    const clusterHost = normalizeConfirmedHost(values["--cluster-host"]);
    const confirmedClusterHost = normalizeConfirmedHost(values["--confirm-cluster-host"]);
    if (clusterHost !== confirmedClusterHost) {
        throw new FileIndexSetupError("Cluster host confirmation is missing or does not match.");
    }
    return { databaseName: target, clusterHost };
};

const runManually = async (args = process.argv.slice(2)) => {
    const { databaseName: confirmedDatabaseName, clusterHost: confirmedClusterHost } = parseConfirmedTarget(args);
    try {
        const { assertApprovedApplicationDatabase } = require("../config/applicationDatabaseTarget");
        assertApprovedApplicationDatabase(confirmedDatabaseName);
    } catch (err) {
        throw new FileIndexSetupError(err.message);
    }
    // Imports that can load environment configuration or connect are deferred
    // until this file is directly executed by an operator.
    const { createConnectDB } = require("../config/db");
    const mongoose = require("mongoose");
    const File = require("../models/File");
    const configuredMongoUri = process.env.MONGODB_URI;
    try {
        const targetMatches = compareConfiguredMongoTarget({
            configuredMongoUri,
            confirmedDatabaseName,
            confirmedClusterHost
        });
        if (!targetMatches.databaseNameMatches || !targetMatches.clusterHostMatches) {
            throw new FileIndexSetupError("Configured MongoDB target does not match the explicitly confirmed target.", targetMatches);
        }
        // Connect using the exact URI just parsed, avoiding a second environment
        // lookup that could point at a different target.
        await createConnectDB({ uri: configuredMongoUri })();
        const names = await ensureFileIndexes({
            FileModel: File,
            confirmedDatabaseName,
            confirmedClusterHost,
            configuredMongoUri
        });
        console.log(`Verified File indexes for database ${confirmedDatabaseName}: ${names.join(", ")}`);
    } catch (error) {
        const diagnostic = safeSetupDiagnostic(error);
        const targetMatchDetails = typeof diagnostic.databaseNameMatches === "boolean" &&
            typeof diagnostic.clusterHostMatches === "boolean"
            ? ` databaseNameMatches: ${diagnostic.databaseNameMatches}; clusterHostMatches: ${diagnostic.clusterHostMatches}.`
            : "";
        console.error(`File index setup failed safely [${diagnostic.category}]: ${diagnostic.message}${targetMatchDetails} No index was intentionally removed or repaired.`);
        process.exitCode = 1;
    } finally {
        if (mongoose.connection.readyState === 1) {
            try {
                await mongoose.disconnect();
            } catch (_) {
                console.error("MongoDB session cleanup failed after File index setup.");
                process.exitCode = 1;
            }
        }
    }
};

if (require.main === module) {
    runManually().catch(() => {
        console.error("File index setup failed safely; target confirmation was not accepted.");
        process.exitCode = 1;
    });
}

module.exports = {
    EXPECTED_INDEXES,
    FileIndexSetupError,
    safeSetupDiagnostic,
    ensureFileIndexes,
    parseConfirmedTarget,
    parseConfiguredMongoTarget,
    compareConfiguredMongoTarget,
    normalizeConfirmedHost
};
