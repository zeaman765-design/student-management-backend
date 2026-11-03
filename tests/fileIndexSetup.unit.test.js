const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const File = require("../models/File");
const {
    EXPECTED_INDEXES,
    FileIndexSetupError,
    ensureFileIndexes,
    parseConfirmedTarget,
    parseConfiguredMongoTarget,
    compareConfiguredMongoTarget,
    safeSetupDiagnostic
} = require("../scripts/ensureFileIndexes");

const confirmedTarget = {
    confirmedDatabaseName: "express",
    confirmedClusterHost: "cluster.example.test",
    configuredMongoUri: "mongodb+srv://cluster.example.test/express?retryWrites=true"
};

const makeFixture = ({ records = [], indexes = [], createFailure } = {}) => {
    const actualIndexes = indexes.map((index) => ({ ...index }));
    const createCalls = [];
    const model = {
        schema: File.schema,
        db: { readyState: 1, name: "express" },
        collection: {
            indexes: async () => actualIndexes.map((index) => ({ ...index })),
            find: (_filter, options) => {
                assert.deepEqual(options, { projection: { _id: 0, storageKey: 1 } });
                return {
                    async *[Symbol.asyncIterator]() {
                        for (const record of records) yield record;
                    }
                };
            },
            createIndex: async (key, options) => {
                createCalls.push({ key, options });
                if (createFailure) throw createFailure;
                actualIndexes.push({ name: options.name, key, ...options });
                return options.name;
            }
        }
    };
    return { model, createCalls, actualIndexes };
};

const validKey = (letter = "a") => letter.repeat(64);
const exactExistingIndexes = () => EXPECTED_INDEXES.map(({ key, options }) => ({
    name: options.name,
    key: { ...key },
    ...options
}));

test("setup diagnostics report safe categories without exposing raw driver details", () => {
    assert.deepEqual(safeSetupDiagnostic(new FileIndexSetupError("Existing File indexes could not be verified.")), {
        category: "INDEX_SETUP",
        message: "Existing File indexes could not be verified."
    });
    const unsafe = new Error("mongodb://user:password@private-host/db C:\\private\\path");
    unsafe.name = "MongoServerSelectionError";
    assert.deepEqual(safeSetupDiagnostic(unsafe), {
        category: "DATABASE_UNAVAILABLE",
        message: "MongoDB connection or server selection failed."
    });
    assert.doesNotMatch(JSON.stringify(safeSetupDiagnostic(unsafe)), /password|private-host|C:\\\\private/);
    const unknown = new Error("secret token and full driver output");
    assert.deepEqual(safeSetupDiagnostic(unknown), {
        category: "UNEXPECTED_FAILURE",
        message: "Unexpected setup failure; diagnostic details were withheld."
    });
});

test("setup creates only the two exact indexes declared by File and verifies them afterward", async () => {
    const fixture = makeFixture({ records: [{ storageKey: validKey() }] });
    const result = await ensureFileIndexes({ FileModel: fixture.model, ...confirmedTarget });

    assert.deepEqual(result, ["file_storage_key_unique", "file_owner_created_lookup"]);
    assert.deepEqual(fixture.createCalls, EXPECTED_INDEXES.map(({ key, options }) => ({ key, options })));
    assert.deepEqual(fixture.actualIndexes, exactExistingIndexes());
    assert.equal(mongoose.connection.readyState, 0, "the setup helper must not connect to MongoDB");
});

test("matching existing index definitions are accepted without writes", async () => {
    const fixture = makeFixture({ indexes: exactExistingIndexes() });
    await ensureFileIndexes({ FileModel: fixture.model, ...confirmedTarget });
    assert.deepEqual(fixture.createCalls, []);
});

test("database target must match before preflight or index writes", async () => {
    const fixture = makeFixture();
    await assert.rejects(
        ensureFileIndexes({ ...confirmedTarget, FileModel: fixture.model, confirmedDatabaseName: "another_database" }),
        { name: "FileIndexSetupError" }
    );
    assert.deepEqual(fixture.createCalls, []);
    const args = ["--database", "express", "--confirm-database", "express",
        "--cluster-host", "cluster.example.test", "--confirm-cluster-host", "cluster.example.test"];
    assert.deepEqual(parseConfirmedTarget(args), {
        databaseName: "express", clusterHost: "cluster.example.test"
    });
    assert.throws(() => parseConfirmedTarget([
        ...args.slice(0, 4), "--cluster-host", "one.example.test",
        "--confirm-cluster-host", "two.example.test"
    ]), FileIndexSetupError);
    assert.throws(() => parseConfirmedTarget([
        ...args.slice(0, 4), "--cluster-host", "cluster.example.test", "--confirm-cluster-host", "cluster.example.test",
        "--unexpected", "value"
    ]), FileIndexSetupError);
});

test("configured database and cluster host must match explicit confirmations", async () => {
    const fixture = makeFixture();
    await assert.rejects(ensureFileIndexes({
        ...confirmedTarget,
        FileModel: fixture.model,
        configuredMongoUri: "mongodb+srv://other-cluster.example.test/express"
    }), /does not match the explicitly confirmed target/);
    assert.deepEqual(fixture.createCalls, []);

    assert.deepEqual(parseConfiguredMongoTarget("mongodb+srv://cluster.example.test/express"), {
        databaseName: "express", clusterHost: "cluster.example.test"
    });
    assert.throws(() => parseConfiguredMongoTarget("not-a-mongodb-uri"), FileIndexSetupError);
});

test("configured target rejects dbName overrides before File index setup can write", async () => {
    const overrides = [
        "dbName=other_test",
        "DBNAME=other_test",
        "dbName=astu_test&DBNAME=other_test",
        "%64bName=other_test"
    ];

    for (const override of overrides) {
        const uri = `${confirmedTarget.configuredMongoUri}&${override}`;
        assert.throws(() => parseConfiguredMongoTarget(uri), FileIndexSetupError);

        const fixture = makeFixture();
        await assert.rejects(
            ensureFileIndexes({ ...confirmedTarget, configuredMongoUri: uri, FileModel: fixture.model }),
            FileIndexSetupError
        );
        assert.deepEqual(fixture.createCalls, []);
    }
});

test("target comparison reports only database-name and hostname match booleans", () => {
    const base = {
        configuredMongoUri: "mongodb+srv://cluster.example.test/astu_test",
        confirmedDatabaseName: "astu_test",
        confirmedClusterHost: "cluster.example.test"
    };
    assert.deepEqual(compareConfiguredMongoTarget({ ...base, confirmedDatabaseName: "other_test" }), {
        databaseNameMatches: false,
        clusterHostMatches: true
    });
    assert.deepEqual(compareConfiguredMongoTarget({ ...base, confirmedClusterHost: "other.example.test" }), {
        databaseNameMatches: true,
        clusterHostMatches: false
    });
    assert.deepEqual(compareConfiguredMongoTarget(base), {
        databaseNameMatches: true,
        clusterHostMatches: true
    });
    const mismatch = new FileIndexSetupError("Configured MongoDB target does not match the explicitly confirmed target.",
        compareConfiguredMongoTarget({ ...base, confirmedClusterHost: "other.example.test" }));
    assert.deepEqual(safeSetupDiagnostic(mismatch), {
        category: "TARGET_OR_CONNECTION_CHECK",
        message: "Configured MongoDB target does not match the explicitly confirmed target.",
        databaseNameMatches: true,
        clusterHostMatches: false
    });
    assert.doesNotMatch(JSON.stringify(safeSetupDiagnostic(mismatch)), /astu_test|example\.test/i);
});

test("incompatible existing definitions fail without creating or dropping indexes", async () => {
    const indexes = exactExistingIndexes();
    indexes[0] = { ...indexes[0], unique: false };
    const fixture = makeFixture({ indexes });
    await assert.rejects(
        ensureFileIndexes({ FileModel: fixture.model, ...confirmedTarget }),
        /incompatible File index/
    );
    assert.deepEqual(fixture.createCalls, []);

    const unexpectedOption = exactExistingIndexes();
    unexpectedOption[1] = { ...unexpectedOption[1], hidden: true };
    const secondFixture = makeFixture({ indexes: unexpectedOption });
    await assert.rejects(
        ensureFileIndexes({ FileModel: secondFixture.model, ...confirmedTarget }),
        /incompatible File index/
    );
    assert.deepEqual(secondFixture.createCalls, []);
});

test("malformed unique, sparse, and hidden options are rejected without coercion", async (t) => {
    const cases = [
        ["unique string false", 0, { unique: "false" }],
        ["unique numeric zero", 0, { unique: 0 }],
        ["sparse numeric one", 0, { sparse: 1 }],
        ["hidden string false", 1, { hidden: "false" }]
    ];
    for (const [label, indexPosition, malformedOptions] of cases) {
        await t.test(label, async () => {
            const indexes = exactExistingIndexes();
            indexes[indexPosition] = { ...indexes[indexPosition], ...malformedOptions };
            const fixture = makeFixture({ indexes });
            await assert.rejects(
                ensureFileIndexes({ FileModel: fixture.model, ...confirmedTarget }),
                /incompatible File index/
            );
            assert.deepEqual(fixture.createCalls, []);
        });
    }
});

test("missing, invalid, or duplicate storage keys stop setup before any index write", async (t) => {
    for (const [label, records, expectedText] of [
        ["missing key", [{}], /invalid storage keys/],
        ["malformed key", [{ storageKey: "not-a-key" }], /invalid storage keys/],
        ["duplicate key", [{ storageKey: validKey() }, { storageKey: validKey() }], /duplicate storage keys/]
    ]) {
        await t.test(label, async () => {
            const fixture = makeFixture({ records });
            await assert.rejects(
                ensureFileIndexes({ FileModel: fixture.model, ...confirmedTarget }),
                expectedText
            );
            assert.deepEqual(fixture.createCalls, []);
        });
    }
});

test("index creation and post-setup verification failures fail safely", async (t) => {
    await t.test("creation failure does not reveal the database error", async () => {
        const fixture = makeFixture({
            createFailure: new Error("driver secret=hidden")
        });
        await assert.rejects(
            ensureFileIndexes({ FileModel: fixture.model, ...confirmedTarget }),
            (error) => {
                assert.equal(error.name, "FileIndexSetupError");
                assert.doesNotMatch(error.message, /driver secret|hidden/);
                return true;
            }
        );
    });

    await t.test("missing read-back index is not reported as success", async () => {
        const fixture = makeFixture();
        fixture.model.collection.createIndex = async (key, options) => {
            fixture.createCalls.push({ key, options });
            return options.name;
        };
        await assert.rejects(
            ensureFileIndexes({ FileModel: fixture.model, ...confirmedTarget }),
            /do not match the approved definitions after setup/
        );
    });
});

test("file index target validation enforces approved application databases and rejection rules", async () => {
    // 1. Valid express target
    const expressArgs = [
        "--database", "express", "--confirm-database", "express",
        "--cluster-host", "cluster.example.test", "--confirm-cluster-host", "cluster.example.test"
    ];
    assert.deepEqual(parseConfirmedTarget(expressArgs), {
        databaseName: "express", clusterHost: "cluster.example.test"
    });
    const expressFixture = makeFixture({ indexes: exactExistingIndexes() });
    const expressResult = await ensureFileIndexes({
        FileModel: expressFixture.model,
        confirmedDatabaseName: "express",
        confirmedClusterHost: "cluster.example.test",
        configuredMongoUri: "mongodb+srv://cluster.example.test/express?retryWrites=true"
    });
    assert.deepEqual(expressResult, ["file_storage_key_unique", "file_owner_created_lookup"]);

    // 2. Valid astu_dev target
    const devArgs = [
        "--database", "astu_dev", "--confirm-database", "astu_dev",
        "--cluster-host", "cluster.example.test", "--confirm-cluster-host", "cluster.example.test"
    ];
    assert.deepEqual(parseConfirmedTarget(devArgs), {
        databaseName: "astu_dev", clusterHost: "cluster.example.test"
    });
    const devFixture = {
        schema: File.schema,
        db: { readyState: 1, name: "astu_dev" },
        collection: {
            indexes: async () => exactExistingIndexes(),
            find: () => ({ async *[Symbol.asyncIterator]() { } }),
            createIndex: async () => { }
        }
    };
    const devResult = await ensureFileIndexes({
        FileModel: devFixture,
        confirmedDatabaseName: "astu_dev",
        confirmedClusterHost: "cluster.example.test",
        configuredMongoUri: "mongodb+srv://cluster.example.test/astu_dev?retryWrites=true"
    });
    assert.deepEqual(devResult, ["file_storage_key_unique", "file_owner_created_lookup"]);

    // 3. Valid express_pilot target
    const pilotArgs = [
        "--database", "express_pilot", "--confirm-database", "express_pilot",
        "--cluster-host", "cluster.example.test", "--confirm-cluster-host", "cluster.example.test"
    ];
    assert.deepEqual(parseConfirmedTarget(pilotArgs), {
        databaseName: "express_pilot", clusterHost: "cluster.example.test"
    });
    const pilotFixture = {
        schema: File.schema,
        db: { readyState: 1, name: "express_pilot" },
        collection: {
            indexes: async () => exactExistingIndexes(),
            find: () => ({ async *[Symbol.asyncIterator]() { } }),
            createIndex: async () => { }
        }
    };
    const pilotResult = await ensureFileIndexes({
        FileModel: pilotFixture,
        confirmedDatabaseName: "express_pilot",
        confirmedClusterHost: "cluster.example.test",
        configuredMongoUri: "mongodb+srv://cluster.example.test/express_pilot?retryWrites=true"
    });
    assert.deepEqual(pilotResult, ["file_storage_key_unique", "file_owner_created_lookup"]);

    // 4. Explicit rejection of astu_batch1_test
    await assert.rejects(
        ensureFileIndexes({
            FileModel: expressFixture.model,
            confirmedDatabaseName: "astu_batch1_test",
            confirmedClusterHost: "cluster.example.test",
            configuredMongoUri: "mongodb+srv://cluster.example.test/astu_batch1_test?retryWrites=true"
        }),
        (err) => {
            assert.equal(err.name, "FileIndexSetupError");
            assert.match(err.message, /express, astu_dev, or express_pilot/);
            return true;
        }
    );

    // 5. Rejection of arbitrary database names
    await assert.rejects(
        ensureFileIndexes({
            FileModel: expressFixture.model,
            confirmedDatabaseName: "arbitrary_db",
            confirmedClusterHost: "cluster.example.test",
            configuredMongoUri: "mongodb+srv://cluster.example.test/arbitrary_db?retryWrites=true"
        }),
        (err) => {
            assert.equal(err.name, "FileIndexSetupError");
            assert.match(err.message, /express, astu_dev, express_pilot/);
            return true;
        }
    );

    // 5. Missing and mismatched confirmation arguments
    assert.throws(() => parseConfirmedTarget([
        "--database", "express", "--confirm-database", "astu_dev",
        "--cluster-host", "cluster.example.test", "--confirm-cluster-host", "cluster.example.test"
    ]), (err) => err.name === "FileIndexSetupError");
    assert.throws(() => parseConfirmedTarget([
        "--database", "express",
        "--cluster-host", "cluster.example.test", "--confirm-cluster-host", "cluster.example.test"
    ]), (err) => err.name === "FileIndexSetupError");
    assert.throws(() => parseConfirmedTarget([
        "--database", "express", "--confirm-database", "express",
        "--cluster-host", "cluster.example.test"
    ]), (err) => err.name === "FileIndexSetupError");

    // 6. URI database and host mismatches
    await assert.rejects(
        ensureFileIndexes({
            FileModel: expressFixture.model,
            confirmedDatabaseName: "express",
            confirmedClusterHost: "cluster.example.test",
            configuredMongoUri: "mongodb+srv://cluster.example.test/astu_dev?retryWrites=true"
        }),
        /does not match the explicitly confirmed target/
    );
    await assert.rejects(
        ensureFileIndexes({
            FileModel: expressFixture.model,
            confirmedDatabaseName: "express",
            confirmedClusterHost: "cluster.example.test",
            configuredMongoUri: "mongodb+srv://wrong-host.example.test/express?retryWrites=true"
        }),
        /does not match the explicitly confirmed target/
    );
});
