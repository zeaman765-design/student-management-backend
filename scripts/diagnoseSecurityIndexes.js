// Read-only security index diagnostic.
// Usage: node .\scripts\diagnoseSecurityIndexes.js --database <DB_NAME> --confirm-database <DB_NAME> --cluster-host <HOST> --confirm-cluster-host <HOST>

let mongoose;
let ConnectionString;
let MODELS = [];
let parseConfirmedTarget;
let compareConfiguredMongoTarget;
let validateTestUri;
const loadDiagnosticModules = () => {
    require("dotenv").config({ quiet: true });
    mongoose = require("mongoose");
    ConnectionString = require("mongodb-connection-string-url").ConnectionString;
    ({ parseConfirmedTarget, compareConfiguredMongoTarget } = require("./ensureFileIndexes"));
    ({ validateTestUri } = require("../tests/helpers/testDatabase"));
    MODELS = [
        require("../models/student"),
        require("../models/Role"),
        require("../models/Permission"),
        require("../models/RolePermission"),
        require("../models/UserRole"),
        require("../models/StudentVerification"),
        require("../models/LecturerInvitation"),
        require("../models/AuditLog")
    ];
};

const CHALLENGE_INDEX_NAME = "student_verification_challenge_unique";
const EXPECTED_SECURITY_INDEX_COUNT = 16;
const TEST_DATABASE_NAME = "astu_batch1_test";
const STATUS = Object.freeze({
    MISSING: "missing",
    COMPATIBLE: "present and compatible",
    INCOMPATIBLE: "present but incompatible",
    UNVERIFIABLE: "unable to verify"
});

const safeErrorClassification = (error) => ({
    errorName: typeof error?.name === "string" &&
        /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(error.name)
        ? error.name
        : "UnknownError",
    ...(Number.isSafeInteger(error?.code) ? { code: error.code } : {})
});

// These are the stable fields returned as index metadata by listIndexes.
// Any other unrecognized field is treated conservatively as unverifiable.
const METADATA_FIELDS = new Set(["v", "key", "name", "ns"]);
const OPTION_FIELDS = new Set([
    "unique",
    "sparse",
    "partialFilterExpression",
    "collation",
    "expireAfterSeconds"
]);
const BOOLEAN_OPTIONS = new Set(["unique", "sparse"]);

const isPlainObject = (value) => value !== null && typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

const stableValue = (value) => {
    if (value === null || ["string", "number", "boolean"].includes(typeof value)) return value;
    if (Array.isArray(value)) return value.map(stableValue);
    if (!isPlainObject(value)) throw new TypeError("Unsupported index metadata value");
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
};

const stableSerialize = (value) => JSON.stringify(stableValue(value));

const sameOrderedKeys = (actual, expected) => {
    if (!isPlainObject(actual) || !isPlainObject(expected)) return false;
    const actualEntries = Object.entries(actual);
    const expectedEntries = Object.entries(expected);
    return actualEntries.length === expectedEntries.length &&
        actualEntries.every(([key, direction], index) =>
            key === expectedEntries[index][0] && direction === expectedEntries[index][1]);
};

const sameKeyFields = (actual, expected) => isPlainObject(actual) && isPlainObject(expected) &&
    Object.keys(actual).length === Object.keys(expected).length &&
    Object.keys(actual).every((key) => Object.prototype.hasOwnProperty.call(expected, key));

const expectedIndexesFromSchemas = () => {
    const expected = [];
    const pairKeys = new Set();

    for (const Model of MODELS) {
        if (!Model?.schema || typeof Model.schema.indexes !== "function" ||
            typeof Model.modelName !== "string" || typeof Model.collection?.name !== "string") {
            throw new Error("Model schema metadata is unavailable");
        }

        for (const [key, options] of Model.schema.indexes()) {
            if (Model.modelName === "StudentVerification" && options?.name === CHALLENGE_INDEX_NAME) continue;
            if (!isPlainObject(key) || !isPlainObject(options) ||
                typeof options.name !== "string" || !options.name.trim()) {
                throw new Error("Expected index definition is malformed");
            }

            const pair = `${Model.modelName}\u0000${options.name}`;
            if (pairKeys.has(pair)) throw new Error("Expected index names are ambiguous");
            pairKeys.add(pair);

            for (const optionName of Object.keys(options)) {
                if (optionName !== "name" && !OPTION_FIELDS.has(optionName)) {
                    throw new Error("Expected index option is unsupported");
                }
            }
            for (const optionName of BOOLEAN_OPTIONS) {
                if (options[optionName] !== undefined && typeof options[optionName] !== "boolean") {
                    throw new Error("Expected index option is malformed");
                }
            }
            if (options.expireAfterSeconds !== undefined &&
                (!Number.isFinite(options.expireAfterSeconds) || options.expireAfterSeconds < 0)) {
                throw new Error("Expected TTL option is malformed");
            }
            for (const optionName of ["partialFilterExpression", "collation"]) {
                if (options[optionName] !== undefined && !isPlainObject(options[optionName])) {
                    throw new Error("Expected index option is malformed");
                }
            }

            expected.push({
                model: Model.modelName,
                collection: Model.collection.name,
                name: options.name,
                key,
                options
            });
        }
    }

    if (expected.length !== EXPECTED_SECURITY_INDEX_COUNT) {
        throw new Error("Expected security index set is incomplete or unexpected");
    }
    return expected;
};

const hasValidIndexIdentity = (index) => isPlainObject(index) &&
    typeof index.name === "string" && Boolean(index.name) &&
    isPlainObject(index.key) && Object.keys(index.key).length > 0;

const hasValidIndexKeys = (index) => hasValidIndexIdentity(index) &&
    Object.values(index.key).every((direction) =>
        [1, -1].includes(direction) ||
        ["text", "hashed", "2dsphere", "2d", "geoHaystack"].includes(direction));

const hasSupportedCandidateMetadata = (index) => {
    if (index.v !== undefined && (!Number.isInteger(index.v) || index.v < 1)) return false;
    if (index.ns !== undefined && typeof index.ns !== "string") return false;

    for (const field of Object.keys(index)) {
        if (!METADATA_FIELDS.has(field) && !OPTION_FIELDS.has(field)) {
            // Includes buildUUID, hidden, background, and any unrecognized server option.
            return false;
        }
    }
    for (const optionName of BOOLEAN_OPTIONS) {
        if (index[optionName] !== undefined && typeof index[optionName] !== "boolean") return false;
    }
    if (index.expireAfterSeconds !== undefined &&
        (!Number.isFinite(index.expireAfterSeconds) || index.expireAfterSeconds < 0)) return false;
    for (const optionName of ["partialFilterExpression", "collation"]) {
        if (index[optionName] !== undefined && !isPlainObject(index[optionName])) return false;
    }
    return true;
};

const optionValue = (source, name) => {
    if (BOOLEAN_OPTIONS.has(name)) return source[name] === undefined ? false : source[name];
    return source[name] === undefined ? null : stableSerialize(source[name]);
};

const sameIndexDefinition = (actual, expected) => {
    if (actual.name !== expected.name || !sameOrderedKeys(actual.key, expected.key)) return false;
    return [...OPTION_FIELDS].every((name) => optionValue(actual, name) === optionValue(expected.options, name));
};

const inspectCollectionIndexes = async (db, expectedForCollection, diagnostics = []) => {
    let exists;
    try {
        exists = await db.listCollections({ name: expectedForCollection[0].collection }, { nameOnly: true }).hasNext();
    } catch (error) {
        diagnostics.push({
            operation: "listCollections",
            ...safeErrorClassification(error)
        });
        return expectedForCollection.map((item) => ({ ...item, status: STATUS.UNVERIFIABLE }));
    }
    if (!exists) return expectedForCollection.map((item) => ({ ...item, status: STATUS.MISSING }));

    let actualIndexes;
    try {
        actualIndexes = await db.collection(expectedForCollection[0].collection).indexes();
    } catch (error) {
        diagnostics.push({
            operation: "listIndexes",
            ...safeErrorClassification(error)
        });
        return expectedForCollection.map((item) => ({ ...item, status: STATUS.UNVERIFIABLE }));
    }
    if (!Array.isArray(actualIndexes)) {
        return expectedForCollection.map((item) => ({ ...item, status: STATUS.UNVERIFIABLE }));
    }

    // A description without enough identity data may belong to any expected
    // index, so its presence makes the collection's results ambiguous. Well-
    // formed unrelated indexes are evaluated independently below.
    if (actualIndexes.some((index) => !hasValidIndexIdentity(index))) {
        return expectedForCollection.map((item) => ({ ...item, status: STATUS.UNVERIFIABLE }));
    }

    return expectedForCollection.map((item) => {
        const candidates = actualIndexes.filter((index) =>
            index.name === item.name || sameKeyFields(index.key, item.key));
        if (candidates.length === 0) return { ...item, status: STATUS.MISSING };
        if (candidates.length !== 1) return { ...item, status: STATUS.UNVERIFIABLE };

        const [candidate] = candidates;
        if (!hasValidIndexKeys(candidate) || !hasSupportedCandidateMetadata(candidate)) {
            return { ...item, status: STATUS.UNVERIFIABLE };
        }
        try {
            return {
                ...item,
                status: sameIndexDefinition(candidate, item) ? STATUS.COMPATIBLE : STATUS.INCOMPATIBLE
            };
        } catch (_) {
            return { ...item, status: STATUS.UNVERIFIABLE };
        }
    });
};

const inspectAuditSubjectIndex = async (db) => {
    const expectedName = "audit_subject_time_lookup";
    const expectedEntries = [
        ["targetType", 1],
        ["targetId", 1],
        ["occurredAt", -1]
    ];
    const requiredMetadata = ["name", "key"];
    const allowedMetadata = new Set(["name", "key", "v", "ns"]);
    const relevantOptions = new Set([
        "unique",
        "sparse",
        "partialFilterExpression",
        "collation",
        "expireAfterSeconds"
    ]);
    const allowedDirections = new Set([1, -1, "text", "hashed", "2dsphere", "2d", "geoHaystack"]);
    const safeLabel = (value) =>
        typeof value === "string" && /^[A-Za-z0-9_.-]{1,100}$/.test(value)
            ? value
            : "<redacted>";
    const isPlainObject = (value) => value !== null &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        (Object.getPrototypeOf(value) === Object.prototype ||
            Object.getPrototypeOf(value) === null);
    const summarizeOption = (name, value) => {
        if (name === "unique" || name === "sparse") {
            return typeof value === "boolean" ? value : "<malformed>";
        }
        if (name === "expireAfterSeconds") {
            return Number.isFinite(value) && value >= 0 ? value : "<malformed>";
        }
        if (name === "partialFilterExpression" || name === "collation") {
            return isPlainObject(value)
                ? { fields: Object.keys(value).map(safeLabel) }
                : "<malformed>";
        }
        return "<unsupported>";
    };

    try {
        const indexes = await db.collection("auditlogs").indexes();
        if (!Array.isArray(indexes)) return { status: "unable to inspect indexes" };

        const descriptions = indexes.map((index) => {
            try {
                if (!isPlainObject(index)) {
                    return {
                        name: "<malformed>",
                        orderedKeys: [],
                        options: {},
                        missingMetadata: requiredMetadata,
                        unsupportedMetadata: [],
                        malformed: true,
                        candidate: false,
                        keyMatchesExpected: false
                    };
                }

                const missingMetadata = requiredMetadata.filter((field) =>
                    !Object.prototype.hasOwnProperty.call(index, field));
                const unsupportedMetadata = Object.keys(index)
                    .filter((field) => !allowedMetadata.has(field) && !relevantOptions.has(field))
                    .map(safeLabel);
                const keyIsValid = isPlainObject(index.key) && Object.keys(index.key).length > 0;
                const orderedKeys = keyIsValid
                    ? Object.entries(index.key).map(([field, direction]) => [
                        safeLabel(field),
                        allowedDirections.has(direction) ? direction : "<malformed>"
                    ])
                    : [];
                const validDirections = keyIsValid &&
                    Object.values(index.key).every((direction) => allowedDirections.has(direction));
                const keyMatchesExpected = keyIsValid &&
                    JSON.stringify(Object.entries(index.key)) === JSON.stringify(expectedEntries);
                const candidate = index.name === expectedName ||
                    (keyIsValid &&
                        Object.keys(index.key).length === expectedEntries.length &&
                        expectedEntries.every(([field]) =>
                            Object.prototype.hasOwnProperty.call(index.key, field)));

                const options = {};
                for (const name of relevantOptions) {
                    if (Object.prototype.hasOwnProperty.call(index, name)) {
                        options[name] = summarizeOption(name, index[name]);
                    }
                }

                return {
                    name: typeof index.name === "string" ? safeLabel(index.name) : "<malformed>",
                    orderedKeys,
                    options,
                    missingMetadata,
                    unsupportedMetadata,
                    malformed: missingMetadata.length > 0 || !keyIsValid || !validDirections,
                    candidate,
                    keyMatchesExpected
                };
            } catch (_) {
                return {
                    name: "<unverifiable>",
                    orderedKeys: [],
                    options: {},
                    missingMetadata: [],
                    unsupportedMetadata: [],
                    malformed: true,
                    candidate: false,
                    keyMatchesExpected: false
                };
            }
        });

        const candidates = descriptions.filter((item) => item.candidate);
        return {
            status: "inspected",
            indexCount: descriptions.length,
            hasMissingMetadata: descriptions.some((item) => item.missingMetadata.length > 0),
            hasUnsupportedMetadata: descriptions.some((item) => item.unsupportedMetadata.length > 0),
            candidateCount: candidates.length,
            duplicateCandidates: candidates.length > 1,
            candidates: candidates.map(({ name, orderedKeys, options, missingMetadata,
                unsupportedMetadata, malformed, keyMatchesExpected }) => ({
                name,
                orderedKeys,
                options,
                missingMetadata,
                unsupportedMetadata,
                malformed,
                keyMatchesExpected
            }))
        };
    } catch (error) {
        return {
            status: "unable to inspect indexes",
            diagnostic: {
                operation: "listIndexes",
                ...safeErrorClassification(error)
            }
        };
    }
};

const safeRows = (expected, status = STATUS.UNVERIFIABLE) => expected.map((item) => ({
    model: item.model,
    collection: item.collection,
    expectedIndex: item.name,
    status: item.status || status
}));

const toDiagnosticRows = (items) => items.map((item) => ({
    model: item.model,
    collection: item.collection,
    expectedIndex: item.name || item.expectedIndex,
    status: item.status || STATUS.UNVERIFIABLE
}));

const effectiveUriDatabaseMatches = (uri, expectedDatabaseName) => {
    try {
        const parsedConnectionString = new ConnectionString(uri);
        const databaseOverrides = parsedConnectionString.searchParams.getAll("dbName");
        if (databaseOverrides.length > 1) return false;

        // Use the installed driver's own URI option parser without constructing
        // a MongoClient or opening a network connection.
        const { parseOptions } = require("mongodb/lib/connection_string");
        const effectiveDatabaseName = parseOptions(uri).dbName;

        // The driver gives the URI path precedence over a dbName query option.
        // Require any query override to agree with that effective database.
        return typeof effectiveDatabaseName === "string" &&
            effectiveDatabaseName === expectedDatabaseName &&
            (databaseOverrides.length === 0 ||
                (databaseOverrides.length === 1 && databaseOverrides[0] === effectiveDatabaseName));
    } catch (_) {
        return false;
    }
};

const runDiagnostic = async () => {
    let expected = [];
    let diagnosticConnection = null;
    let rows = [];
    let inspectionDiagnostics = [];
    let cleanupDiagnostics = [];
    let auditSubjectIndexDiagnostic = { status: "not inspected" };
    let runFailureDiagnostic = null;
    let targetValidationDiagnostic = null;
    let currentStage = "module_loading";
    let failed = false;
    let cleanupFailed = false;

    try {
        loadDiagnosticModules();
        currentStage = "schema_validation";
        expected = expectedIndexesFromSchemas();
        currentStage = "target_confirmation";
       const target = parseConfirmedTarget(process.argv.slice(2));

currentStage = "configured_target_validation";

if (target.databaseName !== TEST_DATABASE_NAME) {
    throw new Error("Diagnostic is restricted to the approved test database");
}

const testUri = validateTestUri();
        const matches = compareConfiguredMongoTarget({
          configuredMongoUri: testUri,
            confirmedDatabaseName: target.databaseName,
            confirmedClusterHost: target.clusterHost
        });
        if (!matches.databaseNameMatches || !matches.clusterHostMatches) {
            targetValidationDiagnostic = {
                databaseNameMatches: matches.databaseNameMatches,
                clusterHostMatches: matches.clusterHostMatches
            };
            throw new Error("Confirmed target does not match configured target");
        }
        if (!effectiveUriDatabaseMatches(testUri, target.databaseName)) {
            targetValidationDiagnostic = { effectiveDatabaseMatches: false };
            throw new Error("Effective database does not match confirmed target");
        }

        currentStage = "connection";
        diagnosticConnection = mongoose.createConnection();
        await diagnosticConnection.openUri(testUri, { autoIndex: false, autoCreate: false });
        currentStage = "connected_database_verification";
        if (diagnosticConnection.readyState !== 1 || !diagnosticConnection.db ||
            diagnosticConnection.name !== target.databaseName ||
            diagnosticConnection.db.databaseName !== target.databaseName) {
            throw new Error("Connected database target could not be verified");
        }

        const groups = new Map();
        for (const item of expected) {
            if (!groups.has(item.collection)) groups.set(item.collection, []);
            groups.get(item.collection).push(item);
        }

        currentStage = "collection_index_inspection";
        for (const items of groups.values()) {
            rows.push(...await inspectCollectionIndexes(
                diagnosticConnection.db,
                items,
                inspectionDiagnostics
            ));
        }
        currentStage = "audit_index_inspection";
        auditSubjectIndexDiagnostic = await inspectAuditSubjectIndex(diagnosticConnection.db);
    } catch (error) {
        failed = true;
        rows = safeRows(expected);
        auditSubjectIndexDiagnostic = { status: "unable to inspect indexes" };
        runFailureDiagnostic = {
            stage: currentStage,
            ...safeErrorClassification(error),
            ...(targetValidationDiagnostic || {})
        };
    } finally {
        if (diagnosticConnection) {
            try {
                await diagnosticConnection.close();
            } catch (error) {
                cleanupFailed = true;
                cleanupDiagnostics.push({
                    operation: "connectionCleanup",
                    ...safeErrorClassification(error)
                });
            }
        }
    }

    if (cleanupFailed) {
        failed = true;
        rows = safeRows(expected);
    }
    console.log(JSON.stringify(toDiagnosticRows(rows), null, 2));
    console.error(JSON.stringify({
        inspectionDiagnostics,
        auditSubjectIndexDiagnostic,
        runFailureDiagnostic,
        cleanupDiagnostics
    }, null, 2));
    if (failed || rows.some((row) => row.status !== STATUS.COMPATIBLE)) process.exitCode = 1;
};

if (require.main === module) {
    runDiagnostic().catch((error) => {
        // Keep unexpected failures sanitized and visibly unsuccessful too.
        let fallbackRows = [];
        try {
            fallbackRows = safeRows(expectedIndexesFromSchemas());
        } catch (_) {
            fallbackRows = [{
                model: "security-index-diagnostic",
                collection: "",
                expectedIndex: "all",
                status: STATUS.UNVERIFIABLE
            }];
        }
        console.log(JSON.stringify(toDiagnosticRows(fallbackRows), null, 2));
        console.error(JSON.stringify({
            auditSubjectIndexDiagnostic: { status: "unable to inspect indexes" },
            runFailureDiagnostic: {
                stage: "unhandled",
                ...safeErrorClassification(error)
            },
            cleanupDiagnostics: { status: "not available in outer catch" }
        }, null, 2));
        process.exitCode = 1;
    });
}
