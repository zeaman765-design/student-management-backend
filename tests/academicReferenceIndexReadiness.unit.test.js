const assert = require("node:assert/strict");
const { test } = require("node:test");
const AcademicYear = require("../models/AcademicYear");
const OrganizationalUnit = require("../models/OrganizationalUnit");
const Department = require("../models/Department");
const Program = require("../models/Program");
const {
    APPROVED_INDEXES,
    checkDataIntegrity,
    getExpectedIndexes,
    inspectIndexDescriptions
} = require("../services/academicReferenceIndexReadiness");

const MODELS = [AcademicYear, OrganizationalUnit, Department, Program];
const indexListFor = (Model) => [
    { name: "_id_", key: { _id: 1 } },
    ...getExpectedIndexes(Model).map((item) => ({
        name: item.name,
        key: item.key,
        ...item.options
    }))
];

test("the approved index set is exactly the five model-declared reference indexes", () => {
    assert.equal(APPROVED_INDEXES.length, 5);
    assert.deepEqual(MODELS.map((Model) => Model.collection.name), [
        "academicyears", "organizationalunits", "departments", "programs"
    ]);
    assert.deepEqual(MODELS.flatMap((Model) => getExpectedIndexes(Model).map((item) => item.name)), [
        "name_1", "one_current_academic_year", "code_1",
        "organizationalUnit_1_code_1", "department_1_code_1"
    ]);
});

test("index inspection accepts exact definitions and reports missing, incompatible, and ambiguous candidates", () => {
    for (const Model of MODELS) {
        assert.deepEqual(inspectIndexDescriptions(Model, indexListFor(Model)).issues, []);
    }

    const simpleCollationIndexes = indexListFor(OrganizationalUnit).map((index) =>
        index.name === "code_1" ? { ...index, collation: { locale: "simple" } } : index
    );
    assert.deepEqual(inspectIndexDescriptions(OrganizationalUnit, simpleCollationIndexes).issues, []);

    const unit = OrganizationalUnit;
    const expectedIndex = indexListFor(unit).find((index) => index.name === "code_1");
    const missing = inspectIndexDescriptions(unit, [{ name: "_id_", key: { _id: 1 } }]);
    assert.equal(missing.missing.length, 1);
    assert.match(missing.issues[0], /code_1 is missing/);

    const incompatible = inspectIndexDescriptions(unit, [
        { name: "_id_", key: { _id: 1 } },
        { ...expectedIndex, unique: false }
    ]);
    assert.match(incompatible.issues[0], /incompatible existing index/);

    const unsupportedOption = inspectIndexDescriptions(unit, [
        { name: "_id_", key: { _id: 1 } },
        { ...expectedIndex, storageEngine: { wiredTiger: { configString: "unsupported" } } }
    ]);
    assert.match(unsupportedOption.issues[0], /incompatible existing index/);

    const ambiguous = inspectIndexDescriptions(unit, [
        { name: "_id_", key: { _id: 1 } },
        expectedIndex,
        { name: "legacy_code", key: { code: -1 }, unique: true }
    ]);
    assert.match(ambiguous.issues[0], /ambiguous existing index candidates/);
});

test("data preflight preserves normalized-code and current-year checks without writes", async () => {
    const duplicateCodeModel = {
        modelName: "Department",
        collection: { name: "departments", createIndex: () => assert.fail("data preflight must not create indexes") },
        aggregate: async () => [{ count: 2 }]
    };
    const codeResult = await checkDataIntegrity(duplicateCodeModel);
    assert.equal(codeResult.flags.indexDataReady, false);
    assert.match(codeResult.issues[0], /trimming and uppercasing within an organizational unit/);

    const multipleCurrentYears = {
        modelName: "AcademicYear",
        collection: { name: "academicyears", createIndex: () => assert.fail("data preflight must not create indexes") },
        countDocuments: async (filter = {}) => filter.isCurrent ? 2 : 3,
        aggregate: async () => []
    };
    const yearResult = await checkDataIntegrity(multipleCurrentYears);
    assert.equal(yearResult.flags.currentYearDataReady, false);
    assert.match(yearResult.issues[0], /Multiple academic years are marked current/);
});

test("the model readiness entry points only read indexes and data", async () => {
    for (const Model of MODELS) {
        let createIndexCalls = 0;
        const fake = {
            modelName: Model.modelName,
            schema: Model.schema,
            collection: {
                name: Model.collection.name,
                indexes: async () => indexListFor(Model),
                createIndex: async () => { createIndexCalls += 1; }
            },
            aggregate: async () => [],
            countDocuments: async (filter = {}) => filter.isCurrent ? 0 : 0
        };
        const issues = await Model.checkSafeIndexes.call(fake);
        assert.deepEqual(issues, [], `${Model.modelName} should pass the clean offline stub`);
        assert.equal(createIndexCalls, 0, `${Model.modelName} readiness must not create indexes`);
    }
});
