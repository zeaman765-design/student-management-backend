// Batch 1 integration tests are opt-in only. The guard must execute before
// dotenv or any model/database helper is loaded when the flag is absent. The
// helper still requires the approved test URI/host and an empty database.
const { test } = require("node:test");

const OPT_IN_ENV = "ASTU_RUN_BATCH1_INTEGRATION";

if (process.env[OPT_IN_ENV] === "1") {
    runIntegrationTests();
} else {
    test("Batch 1 integration tests require explicit opt-in", {
        skip: `Set ${OPT_IN_ENV}=1 or use the dedicated npm script.`
    }, () => {});
}

function runIntegrationTests() {
    require("dotenv").config();
    const assert = require("node:assert/strict");

    const AcademicYear = require("../models/AcademicYear");
    const Class = require("../models/Class");
    const OrganizationalUnit = require("../models/OrganizationalUnit");
    const Department = require("../models/Department");
    const Program = require("../models/Program");
    const academicYearController = require("../controllers/academicYearController");
    const classController = require("../controllers/classController");
    const organizationalUnitController = require("../controllers/organizationalUnitController");
    const departmentController = require("../controllers/departmentController");
    const programController = require("../controllers/programController");
    const {
        mongoose,
        connectTestDatabase,
        assertSafeConnection,
        trackTestRecord,
        cleanupTestRecords,
        stopAuditTracking
    } = require("./helpers/testDatabase");

const callController = async (handler, req) => {
    const response = {
        statusCode: undefined,
        body: undefined,
        responded: false,
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; this.responded = true; return this; }
    };
    let forwardedError;
    await handler(req, response, (error) => { forwardedError = error; });
    return { ...response, error: forwardedError };
};

const assertControllerOutcome = (result, responseStatuses, forwardedStatuses, message) => {
    if (result.error) {
        assert.equal(result.responded, false, `${message}: forwarded errors must not also send a response`);
        assert.ok(forwardedStatuses.includes(result.error.statusCode),
            `${message}: unexpected forwarded error (${result.error.statusCode || result.error.message})`);
        return;
    }
    assert.equal(result.responded, true, `${message}: controller did not send a response`);
    assert.ok(responseStatuses.includes(result.statusCode),
        `${message}: unexpected HTTP response status ${result.statusCode}`);
};

const startTogether = async (first, second) => {
    let ready = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const run = async (operation) => {
        ready += 1;
        if (ready === 2) release();
        await gate;
        return operation();
    };
    return Promise.all([run(first), run(second)]);
};

const makeAcademicYear = async (name, isCurrent) => {
    const year = await AcademicYear.create({
        name,
        startDate: new Date("2025-09-01T00:00:00.000Z"),
        endDate: new Date("2026-06-30T00:00:00.000Z"),
        isCurrent
    });
    trackTestRecord(AcademicYear, year._id);
    return year;
};

const createDeclaredTestIndexes = async (Model) => {
    for (const [keys, options] of Model.schema.indexes()) {
        const name = options.name || Object.entries(keys).map(([field, direction]) => `${field}_${direction}`).join("_");
        const createOptions = Object.fromEntries(Object.entries(options)
            .filter(([option]) => !["_autoIndex", "background"].includes(option)));
        await Model.collection.createIndex(keys, { ...createOptions, name });
    }
};

const insertLegacyAcademicYear = async (name, isCurrent) => {
    const year = {
        _id: new mongoose.Types.ObjectId(),
        name,
        startDate: new Date("2025-09-01T00:00:00.000Z"),
        endDate: new Date("2026-06-30T00:00:00.000Z"),
        isCurrent,
        createdAt: new Date(),
        updatedAt: new Date()
    };
    trackTestRecord(AcademicYear, year._id);
    await AcademicYear.collection.insertOne(year);
    return year;
};

const assertNoTemporaryLockFields = async (yearId) => {
    assertSafeConnection();
    const rawYear = await AcademicYear.collection.findOne({ _id: yearId });
    assert.ok(rawYear, "Academic year should still exist after the failed transaction");
    assert.deepEqual(
        Object.keys(rawYear).filter((key) => key.startsWith("__astuTxnLock_")),
        [],
        "Aborted transaction must not leave a temporary coordination field"
    );
};

test("Batch 1 integration tests on disposable ASTU replica set", async (t) => {
    await connectTestDatabase();
    t.after(async () => {
        try {
            await cleanupTestRecords();
        } finally {
            stopAuditTracking();
            await mongoose.disconnect();
        }
    });

    assertSafeConnection();
    const hello = await mongoose.connection.db.admin().command({ hello: 1 });
    assert.ok((typeof hello.setName === "string" && hello.setName.length > 0) || hello.msg === "isdbgrid",
        "Integration tests require a replica-set or sharded topology");
    assert.ok(Number.isFinite(hello.logicalSessionTimeoutMinutes),
        "Integration tests require MongoDB sessions for transaction support");
    assert.ok(Number.isInteger(hello.maxWireVersion) && hello.maxWireVersion >= 7,
        "Integration tests require a MongoDB version that supports multi-document transactions");

    // The connection disables Mongoose auto-indexing, so create the schema's
    // declared unique index explicitly in the validated empty test database.
    const classUniqueDefinition = Class.schema.indexes().find(([keys, options]) =>
        keys.name === 1 && keys.academicYear === 1 && options.unique === true
    );
    assert.ok(classUniqueDefinition, "Class schema must declare a unique name/academicYear index");
    const [classUniqueKeys, classUniqueOptions] = classUniqueDefinition;
    const classUniqueIndexName = classUniqueOptions.name || "name_1_academicYear_1";
    const classCreateOptions = Object.fromEntries(Object.entries(classUniqueOptions)
        .filter(([option]) => !["_autoIndex", "background"].includes(option)));
    await Class.collection.createIndex(classUniqueKeys, {
        ...classCreateOptions,
        name: classUniqueIndexName
    });
    const classIndexes = await Class.collection.indexes();
    const classUniqueIndex = classIndexes.find((index) =>
        index.name === classUniqueIndexName &&
        JSON.stringify(index.key) === JSON.stringify(classUniqueKeys) &&
        index.unique === true && index.sparse !== true && !index.partialFilterExpression
    );
    assert.ok(classUniqueIndex, "The declared unique Class name/academicYear index must exist before duplicate tests");

    // This fixture explicitly prepares only the guarded disposable test database.
    // Application startup itself only verifies existing index metadata.
    for (const Model of [AcademicYear, OrganizationalUnit, Department, Program]) {
        await createDeclaredTestIndexes(Model);
        const issues = await Model.checkSafeIndexes();
        assert.deepEqual(issues, [], `${Model.modelName} indexes must be ready for the test suite`);
    }

    await t.test("trim-equivalent legacy academic-year names block readiness without changing records", async () => {
        await cleanupTestRecords();
        const exactName = await insertLegacyAcademicYear("Legacy Year 2025", true);
        const paddedName = await insertLegacyAcademicYear("  Legacy Year 2025  ", false);

        const issues = await AcademicYear.checkSafeIndexes();
        assert.ok(issues.some((issue) => issue.includes("after trimming")));
        assert.equal(AcademicYear.nameIndexReady, false);

        const createResult = await callController(academicYearController.createAcademicYear, {
            body: {
                name: "Legacy Year 2025",
                startDate: "2025-09-01",
                endDate: "2026-06-30"
            }
        });
        const updateResult = await callController(academicYearController.updateAcademicYear, {
            params: { id: String(exactName._id) },
            body: { name: "Another Year" }
        });
        assertControllerOutcome(createResult, [409], [], "Unsafe academic-year name index blocks create");
        assertControllerOutcome(updateResult, [409], [], "Unsafe academic-year name index blocks update");

        const records = await AcademicYear.collection.find({
            _id: { $in: [exactName._id, paddedName._id] }
        }).toArray();
        assert.deepEqual(
            records.map((record) => record.name).sort(),
            ["  Legacy Year 2025  ", "Legacy Year 2025"],
            "Readiness checks and blocked writes must not rewrite legacy names"
        );
    });

    await t.test("malformed legacy academic-year names block readiness without changing records", async () => {
        await cleanupTestRecords();
        const nonStringName = await insertLegacyAcademicYear(2025, true);
        const blankName = await insertLegacyAcademicYear("   ", false);

        const issues = await AcademicYear.checkSafeIndexes();
        assert.ok(issues.some((issue) => issue.includes("Malformed or blank")));
        assert.equal(AcademicYear.nameIndexReady, false);

        const storedNonString = await AcademicYear.collection.findOne({ _id: nonStringName._id });
        const storedBlank = await AcademicYear.collection.findOne({ _id: blankName._id });
        assert.equal(storedNonString.name, 2025);
        assert.equal(storedBlank.name, "   ");
    });

    await t.test("a single padded legacy name blocks equivalent create and update names", async () => {
        await cleanupTestRecords();
        const paddedName = await insertLegacyAcademicYear("  Padded Legacy Year  ", true);
        const updateTarget = await insertLegacyAcademicYear("Other Legacy Year", false);

        const issues = await AcademicYear.checkSafeIndexes();
        assert.deepEqual(issues, [], "A single padded name is not an existing duplicate");
        assert.equal(AcademicYear.nameIndexReady, true);

        const createResult = await callController(academicYearController.createAcademicYear, {
            body: {
                name: "Padded Legacy Year",
                startDate: "2025-09-01",
                endDate: "2026-06-30"
            }
        });
        const updateResult = await callController(academicYearController.updateAcademicYear, {
            params: { id: String(updateTarget._id) },
            body: { name: " Padded Legacy Year " }
        });
        assertControllerOutcome(createResult, [409], [], "Normalized duplicate blocks create");
        assertControllerOutcome(updateResult, [409], [], "Normalized duplicate blocks update");

        const records = await AcademicYear.collection.find({
            _id: { $in: [paddedName._id, updateTarget._id] }
        }).toArray();
        assert.deepEqual(
            records.map((record) => record.name).sort(),
            ["  Padded Legacy Year  ", "Other Legacy Year"].sort(),
            "Rejected name updates must leave both existing records unchanged"
        );
    });

    await t.test("concurrent current-year switch and deletion preserve exactly one current year", async () => {
        await cleanupTestRecords();
        AcademicYear.nameIndexReady = true;
        AcademicYear.currentYearIndexReady = true;
        const current = await makeAcademicYear("Test Year A", true);
        const target = await makeAcademicYear("Test Year B", false);

        const collection = AcademicYear.collection;
        const originalUpdateOne = collection.updateOne;
        const originalFindOneAndUpdate = collection.findOneAndUpdate;
        let arrived = 0;
        const arrivals = new Set();
        let releaseWrites;
        let rejectWrites;
        const writeBarrier = new Promise((resolve, reject) => {
            releaseWrites = resolve;
            rejectWrites = reject;
        });
        // Mark an early rejection as handled even if the peer has not reached
        // the barrier yet. The peer will still receive the rejection when it
        // awaits writeBarrier.
        writeBarrier.catch(() => {});
        const timeout = setTimeout(() => {
            rejectWrites(new Error("Year switch and deletion did not reach their transactional writes"));
        }, 5000);
        timeout.unref?.();

        const waitAtWriteBarrier = async (kind, original, receiver, args) => {
            arrivals.add(kind);
            arrived += 1;
            if (arrived === 2) {
                clearTimeout(timeout);
                releaseWrites();
            }
            await writeBarrier;
            return original.apply(receiver, args);
        };

        collection.updateOne = function (filter, update, options) {
            const isDeleteLockWrite = options?.session &&
                String(filter?._id) === String(target._id) &&
                Object.keys(update?.$set || {}).some((field) => field.startsWith("__astuTxnLock_"));
            if (isDeleteLockWrite) {
                return waitAtWriteBarrier("delete-lock-write", originalUpdateOne, this, arguments);
            }
            return originalUpdateOne.apply(this, arguments);
        };
        collection.findOneAndUpdate = function (filter, update, options) {
            const isSwitchTargetWrite = options?.session &&
                String(filter?._id) === String(target._id) && update?.$set?.isCurrent === true;
            if (isSwitchTargetWrite) {
                return waitAtWriteBarrier("switch-target-write", originalFindOneAndUpdate, this, arguments);
            }
            return originalFindOneAndUpdate.apply(this, arguments);
        };

        let switchResult;
        let deleteResult;
        try {
            [switchResult, deleteResult] = await startTogether(
                async () => {
                    try {
                        return await callController(academicYearController.updateAcademicYear, {
                            params: { id: String(target._id) },
                            body: { isCurrent: true },
                            user: { _id: new mongoose.Types.ObjectId() }
                        });
                    } catch (error) {
                        rejectWrites(error);
                        throw error;
                    }
                },
                async () => {
                    try {

return await callController(academicYearController.deleteAcademicYear, {
    params: { id: String(target._id) },
    body: {},
    user: { _id: new mongoose.Types.ObjectId() }
});

                    } catch (error) {
                        rejectWrites(error);
                        throw error;
                    }
                }
            );
        } finally {
            clearTimeout(timeout);
            collection.updateOne = originalUpdateOne;
            collection.findOneAndUpdate = originalFindOneAndUpdate;
        }

        assert.deepEqual([...arrivals].sort(), ["delete-lock-write", "switch-target-write"],
            "Both transactions must reach their conflicting writes before either is released");
        assertControllerOutcome(switchResult, [200, 404, 409], [503], "Concurrent year switch");
        assertControllerOutcome(deleteResult, [200], [404, 409, 503], "Concurrent year deletion");
        const currentYears = await AcademicYear.find({ isCurrent: true });
        assert.equal(currentYears.length, 1, "There must be exactly one current year after setup");
        const survivingCurrent = await AcademicYear.findById(current._id);
        const survivingTarget = await AcademicYear.findById(target._id);
        const switchState = survivingCurrent && survivingTarget &&
            survivingCurrent.isCurrent === false && survivingTarget.isCurrent === true;
        const deletionState = survivingCurrent && !survivingTarget && survivingCurrent.isCurrent === true;
        const neitherState = survivingCurrent && survivingTarget &&
            survivingCurrent.isCurrent === true && survivingTarget.isCurrent === false;
        const hasUncertainOutcome = switchResult.error?.statusCode === 503 ||
            deleteResult.error?.statusCode === 503;

        if (switchResult.responded && switchResult.statusCode === 200) {
            assert.ok(switchState, "A successful switch must leave the target current and the original year noncurrent");
        } else if (deleteResult.responded && deleteResult.statusCode === 200) {
            assert.ok(deletionState, "A successful deletion must leave the original current year intact");
        } else if (hasUncertainOutcome) {
            assert.ok(switchState || deletionState || neitherState,
                "An uncertain commit must leave one complete safe state, without being treated as a rollback");
        } else {
            assert.ok(neitherState,
                "If neither transaction committed, both years must remain with only the original year current");
        }
    });

    await t.test("concurrent class creation and year deletion never leave a dangling reference", async () => {
        await cleanupTestRecords();
        AcademicYear.nameIndexReady = true;
        AcademicYear.currentYearIndexReady = true;
        await makeAcademicYear("Current Test Year", true);
        const candidate = await makeAcademicYear("Class Race Year", false);

        const originalAcquireReferenceLock = AcademicYear.acquireReferenceLock;
        let lockArrivals = 0;
        let releaseLockBarrier;
        let rejectLockBarrier;
        const lockBarrier = new Promise((resolve, reject) => {
            releaseLockBarrier = resolve;
            rejectLockBarrier = reject;
        });
        const lockTimeout = setTimeout(
            () => rejectLockBarrier(new Error("Both concurrent transactions did not reach the academic-year lock")),
            5000
        );
        lockTimeout.unref?.();
        AcademicYear.acquireReferenceLock = async function (...args) {
            lockArrivals += 1;
            if (lockArrivals === 2) {
                clearTimeout(lockTimeout);
                releaseLockBarrier();
            }
            await lockBarrier;
            return originalAcquireReferenceLock.apply(this, args);
        };

        let createResult;
        let deleteResult;
        try {
            [createResult, deleteResult] = await startTogether(
                () => callController(classController.createClass, {
                body: { name: "Race Test Class", academicYear: String(candidate._id) },
                user: { userId: new mongoose.Types.ObjectId() }
                }),
                () => callController(academicYearController.deleteAcademicYear, {
                params: { id: String(candidate._id) }, body: {}
                })
            );
        } finally {
            AcademicYear.acquireReferenceLock = originalAcquireReferenceLock;
        }
        assert.ok(lockArrivals >= 2, "Both transactions must reach the shared lock barrier");

        if (createResult.statusCode === 201 && createResult.body?._id) {
            trackTestRecord(Class, createResult.body._id);
        }
        assertControllerOutcome(createResult, [201], [404, 409, 503], "Concurrent class creation");
        assertControllerOutcome(deleteResult, [200], [404, 409, 503], "Concurrent year deletion");

        const danglingClass = await Class.findOne({
            academicYear: candidate._id,
            $nor: [{ academicYear: { $in: await AcademicYear.distinct("_id") } }]
        });
        assert.equal(danglingClass, null, "No class may reference a deleted academic year");
    });

    await t.test("a failed class transaction rolls back and leaves no coordination field", async () => {
        await cleanupTestRecords();
        const year = await makeAcademicYear("Rollback Test Year", true);
        const userId = new mongoose.Types.ObjectId();
        const existingClass = await Class.create({
            name: "Duplicate Rollback Class", academicYear: year._id, createdBy: userId
        });
        trackTestRecord(Class, existingClass._id);

        const result = await callController(classController.createClass, {
            body: { name: existingClass.name, academicYear: String(year._id) },
            user: { userId }
        });

        assertControllerOutcome(result, [409], [], "Duplicate class rollback");
        assert.equal(await Class.countDocuments({ academicYear: year._id }), 1,
            "Failed transaction must not create a second class");
        await assertNoTemporaryLockFields(year._id);
    });

    await t.test("legacy organizational codes that normalize equally block index readiness", async () => {
        await cleanupTestRecords();
        const variants = ["cs", "CS", " CS "];
        const unitRecords = variants.map((code) => ({ _id: new mongoose.Types.ObjectId(), name: `Unit ${code}`, code }));
        const departmentRecords = variants.map((code) => ({
            _id: new mongoose.Types.ObjectId(), name: `Department ${code}`, code,
            organizationalUnit: unitRecords[0]._id
        }));
        const programRecords = variants.map((code) => ({
            _id: new mongoose.Types.ObjectId(), name: `Program ${code}`, code,
            department: departmentRecords[0]._id
        }));

        unitRecords.forEach((record) => trackTestRecord(OrganizationalUnit, record._id));
        departmentRecords.forEach((record) => trackTestRecord(Department, record._id));
        programRecords.forEach((record) => trackTestRecord(Program, record._id));
        await OrganizationalUnit.collection.insertMany(unitRecords);
        await Department.collection.insertMany(departmentRecords);
        await Program.collection.insertMany(programRecords);

        for (const Model of [OrganizationalUnit, Department, Program]) {
            const issues = await Model.checkSafeIndexes();
            assert.ok(issues.length > 0, `${Model.modelName} should report a normalized duplicate`);
            assert.equal(Model.indexesReady, false, `${Model.modelName} create writes must remain paused`);
        }

        const unitResult = await callController(organizationalUnitController.createOrganizationalUnit, {
            body: { name: "Another Unit", code: "cs" }
        });
        const departmentResult = await callController(departmentController.createDepartment, {
            body: { name: "Another Department", code: "cs", organizationalUnit: String(unitRecords[0]._id) }
        });
        const programResult = await callController(programController.createProgram, {
            body: { name: "Another Program", code: "cs", department: String(departmentRecords[0]._id) }
        });
        for (const result of [unitResult, departmentResult, programResult]) {
            assertControllerOutcome(result, [503], [], "Conflicting normalized code write protection");
        }
        assert.equal(await OrganizationalUnit.countDocuments(), 3);
        assert.equal(await Department.countDocuments(), 3);
        assert.equal(await Program.countDocuments(), 3);
    });

    await t.test("organizational index inspection failure keeps writes unavailable", async () => {
        await cleanupTestRecords();
        OrganizationalUnit.indexesReady = false;
        const originalIndexes = OrganizationalUnit.collection.indexes;
        const originalCreateIndex = OrganizationalUnit.collection.createIndex;
        let createIndexCalls = 0;
        OrganizationalUnit.collection.indexes = async () => {
            throw new Error("deliberate disposable-test inspection failure");
        };
        OrganizationalUnit.collection.createIndex = async (...args) => {
            createIndexCalls += 1;
            return originalCreateIndex.apply(OrganizationalUnit.collection, args);
        };

        try {
            const issues = await OrganizationalUnit.checkSafeIndexes();
            assert.ok(issues.some((issue) => issue.includes("indexes could not be verified")));
            assert.equal(OrganizationalUnit.indexesReady, false);
            assert.equal(createIndexCalls, 0, "Readiness inspection must never create indexes");
            const result = await callController(organizationalUnitController.createOrganizationalUnit, {
                body: { name: "Blocked Unit", code: "SAFE" }
            });
            assertControllerOutcome(result, [503], [], "Index-failure write protection");
            assert.equal(await OrganizationalUnit.countDocuments(), 0,
                "Write protection must prevent creating a record after index failure");
        } finally {
            OrganizationalUnit.collection.indexes = originalIndexes;
            OrganizationalUnit.collection.createIndex = originalCreateIndex;
        }
    });
});
}
