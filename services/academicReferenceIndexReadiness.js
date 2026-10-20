"use strict";

const MODEL_IDENTITIES = Object.freeze({
    AcademicYear: "academicyears",
    OrganizationalUnit: "organizationalunits",
    Department: "departments",
    Program: "programs"
});

const APPROVED_INDEXES = Object.freeze([
    Object.freeze({ modelName: "AcademicYear", collectionName: "academicyears", name: "name_1", key: Object.freeze({ name: 1 }), options: Object.freeze({ unique: true }) }),
    Object.freeze({ modelName: "AcademicYear", collectionName: "academicyears", name: "one_current_academic_year", key: Object.freeze({ isCurrent: 1 }), options: Object.freeze({ unique: true, partialFilterExpression: Object.freeze({ isCurrent: true }) }) }),
    Object.freeze({ modelName: "OrganizationalUnit", collectionName: "organizationalunits", name: "code_1", key: Object.freeze({ code: 1 }), options: Object.freeze({ unique: true }) }),
    Object.freeze({ modelName: "Department", collectionName: "departments", name: "organizationalUnit_1_code_1", key: Object.freeze({ organizationalUnit: 1, code: 1 }), options: Object.freeze({ unique: true }) }),
    Object.freeze({ modelName: "Program", collectionName: "programs", name: "department_1_code_1", key: Object.freeze({ department: 1, code: 1 }), options: Object.freeze({ unique: true }) })
]);

const SCHEMA_OPTION_NAMES = new Set([
    "name", "unique", "sparse", "partialFilterExpression", "collation",
    "expireAfterSeconds", "hidden", "background", "_autoIndex"
]);
const ACTUAL_METADATA_NAMES = new Set(["name", "key", "ns", "v", "background"]);
const ACTUAL_BEHAVIOR_NAMES = new Set([
    "unique", "sparse", "partialFilterExpression", "collation",
    "expireAfterSeconds", "hidden"
]);

const fail = (message) => { throw new Error(message); };

const isPlainObject = (value) => value !== null && typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

const stableValue = (value) => {
    if (Array.isArray(value)) return value.map(stableValue);
    if (!isPlainObject(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
};

const sameValue = (left, right) =>
    JSON.stringify(stableValue(left)) === JSON.stringify(stableValue(right));

const sameOrderedKeys = (left, right) => isPlainObject(left) && isPlainObject(right) &&
    JSON.stringify(Object.entries(left)) === JSON.stringify(Object.entries(right));

const sameFieldSet = (left, right) => isPlainObject(left) && isPlainObject(right) &&
    Object.keys(left).length === Object.keys(right).length &&
    Object.keys(left).every((field) => Object.prototype.hasOwnProperty.call(right, field));

const defaultIndexName = (keys) => Object.entries(keys)
    .map(([field, direction]) => `${field}_${direction}`)
    .join("_");

const normalizedOption = (options, name) => {
    if (["unique", "sparse", "hidden"].includes(name)) {
        return options[name] === undefined ? false : options[name];
    }
    return options[name] === undefined ? null : stableValue(options[name]);
};

const isSimpleOrMissingCollation = (collation) => collation === undefined ||
    (isPlainObject(collation) && Object.keys(collation).length === 1 && collation.locale === "simple");

const validateBooleanOptions = (options) => {
    for (const name of ["unique", "sparse", "hidden"]) {
        if (options[name] !== undefined && typeof options[name] !== "boolean") return false;
    }
    return true;
};

const expectedForModel = (modelName) => APPROVED_INDEXES.filter((item) => item.modelName === modelName);

const getExpectedIndexes = (Model) => {
    if (!Model || typeof Model.modelName !== "string" ||
        MODEL_IDENTITIES[Model.modelName] !== Model.collection?.name ||
        !Model.schema || typeof Model.schema.indexes !== "function") {
        fail("A required academic reference model or collection is unavailable.");
    }

    const expected = expectedForModel(Model.modelName);
    const declared = Model.schema.indexes();
    if (expected.length === 0 || declared.length !== expected.length) {
        fail("A model declares an unexpected academic reference index set.");
    }

    for (const approved of expected) {
        const matches = declared.filter(([keys, options]) =>
            options?.name === approved.name || (!options?.name && defaultIndexName(keys) === approved.name)
        );
        if (matches.length !== 1) fail("A required academic reference index is missing or duplicated in its schema.");
        const [keys, options] = matches[0];
        if (!isPlainObject(options) || !sameOrderedKeys(keys, approved.key) ||
            Object.keys(options).some((name) => !SCHEMA_OPTION_NAMES.has(name)) ||
            !validateBooleanOptions(options) ||
            (options._autoIndex !== undefined && options._autoIndex !== false) ||
            (options.expireAfterSeconds !== undefined &&
                (!Number.isSafeInteger(options.expireAfterSeconds) || options.expireAfterSeconds < 0))) {
            fail("A schema academic reference index differs from its approved definition.");
        }

        const optionNames = ["unique", "sparse", "partialFilterExpression", "collation", "expireAfterSeconds", "hidden"];
        if (optionNames.some((name) => !sameValue(
            normalizedOption(options, name), normalizedOption(approved.options, name)
        ))) {
            fail("A schema academic reference index has unsupported options.");
        }
    }

    return expected;
};

const actualOptionsMatch = (actual, expected) => {
    if (!isPlainObject(actual) || Object.keys(actual).some((name) =>
        !ACTUAL_METADATA_NAMES.has(name) && !ACTUAL_BEHAVIOR_NAMES.has(name)
    ) || !validateBooleanOptions(actual)) return false;
    if (actual.expireAfterSeconds !== undefined &&
        (!Number.isSafeInteger(actual.expireAfterSeconds) || actual.expireAfterSeconds < 0)) return false;
    for (const name of ["partialFilterExpression", "collation"]) {
        if (actual[name] !== undefined && !isPlainObject(actual[name])) return false;
    }
    return ["unique", "sparse", "partialFilterExpression", "collation", "expireAfterSeconds", "hidden"]
        .every((name) => name === "collation"
            ? isSimpleOrMissingCollation(actual.collation) && isSimpleOrMissingCollation(expected.options.collation)
            : sameValue(normalizedOption(actual, name), normalizedOption(expected.options, name)));
};

const candidateMatches = (actual, expected) => actual.name === expected.name &&
    sameOrderedKeys(actual.key, expected.key) && actualOptionsMatch(actual, expected);

const inspectIndexDescriptions = (Model, actualIndexes) => {
    const expected = getExpectedIndexes(Model);
    if (!Array.isArray(actualIndexes)) fail("Existing academic reference indexes could not be verified.");

    const seenNames = new Set();
    for (const actual of actualIndexes) {
        if (!isPlainObject(actual) || typeof actual.name !== "string" || !actual.name ||
            !isPlainObject(actual.key) || Object.keys(actual.key).length === 0 || seenNames.has(actual.name)) {
            fail("Existing academic reference index descriptions are malformed or ambiguous.");
        }
        seenNames.add(actual.name);
    }

    const issues = [];
    const missing = [];
    const compatibleByName = new Map();
    for (const approved of expected) {
        const candidates = actualIndexes.filter((actual) =>
            actual.name === approved.name || sameFieldSet(actual.key, approved.key)
        );
        if (candidates.length > 1) {
            issues.push(`${Model.modelName}.${approved.name} has ambiguous existing index candidates.`);
            compatibleByName.set(approved.name, false);
            continue;
        }
        if (candidates.length === 0) {
            issues.push(`${Model.modelName}.${approved.name} is missing.`);
            missing.push(approved);
            compatibleByName.set(approved.name, false);
            continue;
        }
        if (!candidateMatches(candidates[0], approved)) {
            issues.push(`${Model.modelName}.${approved.name} has an incompatible existing index.`);
            compatibleByName.set(approved.name, false);
            continue;
        }
        compatibleByName.set(approved.name, true);
    }
    return { issues, missing, compatibleByName };
};

const normalizedCodeExpression = {
    $toUpper: {
        $trim: {
            input: {
                $convert: { input: "$code", to: "string", onError: "", onNull: "" }
            }
        }
    }
};

const academicYearDataIntegrity = async (Model) => {
    const currentCount = await Model.countDocuments({ isCurrent: true });
    const totalCount = await Model.countDocuments();
    const malformedNames = await Model.aggregate([
        { $match: { $expr: { $ne: [{ $type: "$name" }, "string"] } } },
        { $limit: 1 }
    ]);
    const blankNames = await Model.aggregate([
        { $match: { $expr: { $eq: [{ $type: "$name" }, "string"] } } },
        { $addFields: { __normalizedName: { $trim: { input: "$name" } } } },
        { $match: { __normalizedName: "" } },
        { $limit: 1 }
    ]);
    const nameDuplicates = await Model.aggregate([
        { $match: { $expr: { $eq: [{ $type: "$name" }, "string"] } } },
        { $addFields: { __normalizedName: { $trim: { input: "$name" } } } },
        { $group: { _id: "$__normalizedName", count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
        { $limit: 1 }
    ]);

    const issues = [];
    const nameIndexDataReady = malformedNames.length === 0 && blankNames.length === 0 && nameDuplicates.length === 0;
    if (!nameIndexDataReady) {
        issues.push(malformedNames.length || blankNames.length
            ? "Malformed or blank academic year names prevent the unique name index."
            : "Duplicate academic year names after trimming prevent the unique name index.");
    }

    let currentYearDataReady = currentCount <= 1;
    if (currentCount > 1) {
        issues.push("Multiple academic years are marked current; the unique current-year index is unsafe.");
    }
    if (currentCount === 0 && totalCount > 0) {
        currentYearDataReady = false;
        issues.push("Academic years exist but none is current; choose a current year before further changes.");
    }
    return { issues, flags: { nameIndexDataReady, currentYearDataReady } };
};

const codeDataIntegrity = async (Model) => {
    const pipeline = [
        { $addFields: { normalizedCode: normalizedCodeExpression } },
        { $group: {
            _id: Model.modelName === "OrganizationalUnit"
                ? "$normalizedCode"
                : Model.modelName === "Department"
                    ? { organizationalUnit: "$organizationalUnit", code: "$normalizedCode" }
                    : { department: "$department", code: "$normalizedCode" },
            count: { $sum: 1 }
        } },
        { $match: { count: { $gt: 1 } } },
        { $limit: 1 }
    ];
    const duplicates = await Model.aggregate(pipeline);
    if (duplicates.length === 0) return { issues: [], flags: { indexDataReady: true } };
    const descriptions = {
        OrganizationalUnit: "Organizational-unit codes conflict after trimming and uppercasing; the unique code index is unavailable.",
        Department: "Department codes conflict after trimming and uppercasing within an organizational unit; the unique index is unavailable.",
        Program: "Program codes conflict after trimming and uppercasing within a department; the unique index is unavailable."
    };
    return { issues: [descriptions[Model.modelName]], flags: { indexDataReady: false } };
};

const checkDataIntegrity = async (Model) => {
    if (!Model || !MODEL_IDENTITIES[Model.modelName] || Model.collection?.name !== MODEL_IDENTITIES[Model.modelName]) {
        return { issues: ["A required academic reference model or collection is unavailable."], flags: {} };
    }
    try {
        return Model.modelName === "AcademicYear"
            ? await academicYearDataIntegrity(Model)
            : await codeDataIntegrity(Model);
    } catch (_) {
        const flags = Model.modelName === "AcademicYear"
            ? { nameIndexDataReady: false, currentYearDataReady: false }
            : { indexDataReady: false };
        return { issues: [`${Model.modelName} data integrity could not be verified.`], flags };
    }
};

const checkModelReadiness = async (Model) => {
    let data = await checkDataIntegrity(Model);
    let indexResult;
    try {
        indexResult = inspectIndexDescriptions(Model, await Model.collection.indexes());
    } catch (_) {
        indexResult = {
            issues: [`${Model?.modelName || "Academic reference"} indexes could not be verified.`],
            compatibleByName: new Map()
        };
    }
    const issues = [...data.issues, ...indexResult.issues];

    if (Model.modelName === "AcademicYear") {
        Model.nameIndexReady = data.flags.nameIndexDataReady === true &&
            indexResult.compatibleByName.get("name_1") === true;
        Model.currentYearIndexReady = data.flags.currentYearDataReady === true &&
            indexResult.compatibleByName.get("one_current_academic_year") === true;
    } else {
        Model.indexesReady = data.flags.indexDataReady === true &&
            indexResult.compatibleByName.get(expectedForModel(Model.modelName)[0]?.name) === true;
    }
    return issues;
};

module.exports = {
    APPROVED_INDEXES,
    MODEL_IDENTITIES,
    checkDataIntegrity,
    checkModelReadiness,
    getExpectedIndexes,
    inspectIndexDescriptions
};
