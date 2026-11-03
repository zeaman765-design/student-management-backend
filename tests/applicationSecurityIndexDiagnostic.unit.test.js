"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const { test } = require("node:test");
const mongoose = require("mongoose");
const setup = require("../services/securityIndexSetup");
const applicationSetup = require("../scripts/ensureApplicationSecurityIndexes");
const diagnostic = require("../scripts/diagnoseApplicationSecurityIndexes");

// Expose the private dependency-injection seam only from an in-memory copy for
// this test file. The production module exports no such runner.
const loadInternalDiagnosticForTests = () => {
    const filename = require.resolve("../scripts/diagnoseApplicationSecurityIndexes");
    const source = `${fs.readFileSync(filename, "utf8")}\n` +
        "module.exports.__testOnlyRunApplicationSecurityIndexDiagnostic = " +
        "runApplicationSecurityIndexDiagnosticInternal;\n";
    const testModule = new Module(filename, module);
    testModule.filename = filename;
    testModule.paths = Module._nodeModulePaths(path.dirname(filename));
    testModule._compile(source, filename);
    return testModule.exports.__testOnlyRunApplicationSecurityIndexDiagnostic;
};
const runInternalDiagnosticForTests = loadInternalDiagnosticForTests();

const HOST = "cluster-fixture.mongodb.net";
const URI = `mongodb+srv://fixture-user:fixture-password@${HOST}/express?retryWrites=true`;
const ARGS = [
    "--database", "express",
    "--confirm-database", "express",
    "--cluster-host", HOST,
    "--confirm-cluster-host", HOST
];

test("diagnostic target validation requires express, astu_dev, or express_pilot and matching host confirmation", () => {
    assert.deepEqual(diagnostic.validateDiagnosticTarget(ARGS, URI), {
        databaseName: "express",
        uri: URI
    });
    const devUri = `mongodb+srv://fixture-user:fixture-password@${HOST}/astu_dev?retryWrites=true`;
    const devArgs = [
        "--database", "astu_dev",
        "--confirm-database", "astu_dev",
        "--cluster-host", HOST,
        "--confirm-cluster-host", HOST
    ];
    assert.deepEqual(diagnostic.validateDiagnosticTarget(devArgs, devUri), {
        databaseName: "astu_dev",
        uri: devUri
    });
    const pilotUri = `mongodb+srv://fixture-user:fixture-password@${HOST}/express_pilot?retryWrites=true`;
    const pilotArgs = [
        "--database", "express_pilot",
        "--confirm-database", "express_pilot",
        "--cluster-host", HOST,
        "--confirm-cluster-host", HOST
    ];
    assert.deepEqual(diagnostic.validateDiagnosticTarget(pilotArgs, pilotUri), {
        databaseName: "express_pilot",
        uri: pilotUri
    });
    assert.throws(() => diagnostic.validateDiagnosticTarget([
        "--database", "astu_batch1_test",
        "--confirm-database", "astu_batch1_test",
        "--cluster-host", HOST,
        "--confirm-cluster-host", HOST
    ], URI));
    assert.throws(() => diagnostic.validateDiagnosticTarget([
        ...ARGS.slice(0, 5), "other.mongodb.net", ...ARGS.slice(6)
    ], URI));
    assert.throws(() => diagnostic.validateDiagnosticTarget(ARGS.slice(0, 6), URI));
});

test("diagnostic target validation rejects URI overrides and never exposes target secrets", () => {
    for (const invalidUri of [
        `mongodb+srv://fixture-user:fixture-password@${HOST}/other`,
        `mongodb+srv://fixture-user:fixture-password@${HOST}/express?dbName=other`,
        `mongodb+srv://fixture-user:fixture-password@${HOST}/express?DBNAME=express&dbName=express`,
        `mongodb+srv://fixture-user:fixture-password@${HOST}/express#fragment`
    ]) {
        let caught;
        try {
            diagnostic.validateDiagnosticTarget(ARGS, invalidUri);
        } catch (error) {
            caught = error;
        }
        assert.ok(caught);
        assert.doesNotMatch(caught.message, /fixture-user|fixture-password|cluster-fixture/);
    }
});

test("index classification distinguishes compatible, conflicting, and ambiguous candidates", () => {
    const expected = setup.prepareSecurityIndexSetup().expected[0];
    const compatible = {
        name: expected.name,
        key: expected.key,
        ...expected.options,
        v: 2
    };
    assert.equal(
        diagnostic.classifyExpectedIndexes([compatible], [expected], undefined, setup)[0].status,
        "compatible"
    );
    assert.equal(
        diagnostic.classifyExpectedIndexes([{
            ...compatible,
            key: { linkedUser: -1 }
        }], [expected], undefined, setup)[0].status,
        "conflicting"
    );
    assert.equal(
        diagnostic.classifyExpectedIndexes([
            compatible,
            { ...compatible, name: "another_linked_user_index" }
        ], [expected], undefined, setup)[0].status,
        "ambiguous"
    );
    assert.equal(
        diagnostic.classifyExpectedIndexes([
            { name: "_id_", key: { _id: 1 } },
            { name: "_id_", key: { _id: 1 } }
        ], [expected], undefined, setup)[0].status,
        "unable to verify"
    );
});

const makeReadOnlyFixture = ({
    duplicateOnAggregate = false,
    collectionCollation,
    failOpen = false,
    failClose = false,
    connectionName = "express",
    databaseName = "express",
    failListCollectionsFor,
    failIndexesFor,
    failFindFor,
    failAggregateFor
} = {}) => {
    const events = [];
    const makeReadFailure = () => Object.assign(new Error("sensitive driver detail"), {
        name: "MongoServerError",
        code: 91
    });
    const connection = {
        readyState: 0,
        name: undefined,
        db: undefined,
        async openUri(uri, options) {
            events.push({ type: "openUri", options });
            if (failOpen) throw makeReadFailure();
            connection.name = connectionName;
            connection.readyState = 1;
            connection.db = {
                databaseName,
                listCollections({ name }) {
                    return {
                        async next() {
                            events.push({ type: "listCollections", name });
                            if (failListCollectionsFor === name) throw makeReadFailure();
                            return { name, options: collectionCollation ? { collation: collectionCollation } : {} };
                        }
                    };
                },
                collection(name) {
                    events.push({ type: "collectionHandle", name });
                    return collections.get(name);
                },
                createCollection() { events.push({ type: "MUTATION:db.createCollection" }); throw new Error("forbidden"); },
                dropCollection() { events.push({ type: "MUTATION:db.dropCollection" }); throw new Error("forbidden"); },
                dropDatabase() { events.push({ type: "MUTATION:db.dropDatabase" }); throw new Error("forbidden"); }
            };
            return connection;
        },
        async close() {
            events.push({ type: "close" });
            if (failClose) throw makeReadFailure();
            connection.readyState = 0;
        }
    };

    const collections = new Map();
    for (const { collectionName } of setup.MODEL_MODULES) {
        collections.set(collectionName, {
            async indexes() {
                events.push({ type: "indexes", collectionName });
                if (failIndexesFor === collectionName) throw makeReadFailure();
                return [{ name: "_id_", key: { _id: 1 }, v: 2 }];
            },
            find(filter, options) {
                events.push({ type: "find", collectionName, filter, options });
                return {
                    async *[Symbol.asyncIterator]() {
                        if (failFindFor === collectionName) throw makeReadFailure();
                    }
                };
            },
            aggregate(pipeline, options) {
                events.push({ type: "aggregate", collectionName, pipeline, options });
                return {
                    async toArray() {
                        if (failAggregateFor === collectionName) throw makeReadFailure();
                        return duplicateOnAggregate ? [{ count: 2 }] : [];
                    }
                };
            },
            createIndex() { events.push({ type: "MUTATION:createIndex" }); throw new Error("forbidden"); },
            dropIndex() { events.push({ type: "MUTATION:dropIndex" }); throw new Error("forbidden"); },
            insertOne() { events.push({ type: "MUTATION:insertOne" }); throw new Error("forbidden"); },
            updateOne() { events.push({ type: "MUTATION:updateOne" }); throw new Error("forbidden"); },
            deleteOne() { events.push({ type: "MUTATION:deleteOne" }); throw new Error("forbidden"); },
            createCollection() { events.push({ type: "MUTATION:createCollection" }); throw new Error("forbidden"); }
        });
    }
    return { connection, events };
};

test("invalid target is rejected before any connection is opened", async () => {
    const originalCreateConnection = mongoose.createConnection;
    let calls = 0;
    mongoose.createConnection = () => {
        calls += 1;
        throw new Error("must not connect");
    };
    try {
        const result = await diagnostic.runApplicationSecurityIndexDiagnostic({
            args: ARGS,
            configuredUri: `mongodb+srv://user:secret@${HOST}/wrong`
        });
        assert.equal(result.status, "incomplete");
        assert.equal(calls, 0);
        assert.doesNotMatch(JSON.stringify(result), /secret|fixture-password|mongodb\+srv/);
    } finally {
        mongoose.createConnection = originalCreateConnection;
    }
});

test("diagnostic uses read-only inspection and preflight helpers for all 17 indexes", async () => {
    const fixture = makeReadOnlyFixture();
    const originalCreateConnection = mongoose.createConnection;
    const setupSpy = {
        ...setup,
        runSecurityIndexSetup() { throw new Error("mutating setup must not be called"); },
        runApplicationSecurityIndexSetup() { throw new Error("mutating runner must not be called"); },
        runTestSecurityIndexSetup() { throw new Error("mutating test runner must not be called"); }
    };
    mongoose.createConnection = () => fixture.connection;
    try {
        const result = await runInternalDiagnosticForTests({
            args: ARGS,
            configuredUri: URI,
            dependencies: { securityIndexSetup: setupSpy }
        });

        assert.equal(result.status, "inspection complete");
        assert.equal(result.collections.length, 8);
        const indexes = result.collections.flatMap((collection) => collection.expectedIndexes);
        assert.equal(indexes.length, 17);
        assert.ok(indexes.some(({ name }) => name === "student_verification_challenge_unique"));
        assert.ok(indexes.every(({ status }) => status === "missing"));
        assert.ok(fixture.events.some(({ type }) => type === "find"));
        assert.ok(fixture.events.some(({ type }) => type === "aggregate"));
        assert.deepEqual(fixture.events.find(({ type }) => type === "openUri").options,
            { autoIndex: false, autoCreate: false });
        assert.equal(fixture.events.at(-1).type, "close");
        assert.equal(fixture.events.some(({ type }) => type.startsWith("MUTATION:")), false);
        assert.doesNotMatch(JSON.stringify(result), /fixture-user|fixture-password|mongodb\+srv|cluster-fixture/);
    } finally {
        mongoose.createConnection = originalCreateConnection;
    }
});

test("unique duplicate and collection-collation blockers are reported as safe summaries", async () => {
    const originalCreateConnection = mongoose.createConnection;
    const duplicateFixture = makeReadOnlyFixture({ duplicateOnAggregate: true });
    mongoose.createConnection = () => duplicateFixture.connection;
    try {
        const result = await diagnostic.runApplicationSecurityIndexDiagnostic({
            args: ARGS,
            configuredUri: URI
        });
        const uniquePreflights = result.collections.flatMap(({ dataPreflight }) => dataPreflight)
            .filter(({ name }) => setup.APPROVED_INDEXES.find((item) => item.name === name)?.options.unique);
        assert.equal(uniquePreflights.length, 9);
        assert.ok(uniquePreflights.every(({ status }) => status === "blocker: duplicate indexed values"));
        assert.doesNotMatch(JSON.stringify(result), /fixture-password|mongodb\+srv|cluster-fixture/);
    } finally {
        mongoose.createConnection = originalCreateConnection;
    }

    const collationFixture = makeReadOnlyFixture({ collectionCollation: { locale: "en" } });
    mongoose.createConnection = () => collationFixture.connection;
    try {
        const result = await diagnostic.runApplicationSecurityIndexDiagnostic({
            args: ARGS,
            configuredUri: URI
        });
        assert.ok(result.collections.every(({ collation }) => collation.startsWith("blocker")));
        assert.ok(result.collections.flatMap(({ dataPreflight }) => dataPreflight)
            .every(({ status }) => status === "not run: collation blocker"));
        assert.equal(collationFixture.events.some(({ type }) => type === "aggregate"), false);
    } finally {
        mongoose.createConnection = originalCreateConnection;
    }
});

const runWithFixture = async (fixtureOptions = {}) => {
    const fixture = makeReadOnlyFixture(fixtureOptions);
    const result = await runInternalDiagnosticForTests({
        args: ARGS,
        configuredUri: URI,
        dependencies: { mongoose: { createConnection: () => fixture.connection } }
    });
    return { fixture, result };
};

test("exported runner cannot accept validator or approved-index overrides", async () => {
    const invalidUriFixture = makeReadOnlyFixture();
    const originalCreateConnection = mongoose.createConnection;
    let connectionCalls = 0;
    mongoose.createConnection = () => {
        connectionCalls += 1;
        return invalidUriFixture.connection;
    };
    try {
        const rejected = await diagnostic.runApplicationSecurityIndexDiagnostic({
            args: ARGS,
            configuredUri: `mongodb+srv://user:secret@${HOST}/wrong`,
            dependencies: {
                validateApplicationTarget: () => ({
                    databaseName: "express",
                    clusterHost: HOST,
                    uri: `mongodb+srv://user:secret@${HOST}/wrong`
                }),
                securityIndexSetup: {
                    prepareSecurityIndexSetup: () => ({ expected: [{ name: "attacker_index" }] })
                },
                mongoose: { createConnection: () => invalidUriFixture.connection }
            }
        });
        assert.equal(rejected.status, "incomplete");
        assert.equal(connectionCalls, 0);

        const validFixture = makeReadOnlyFixture();
        mongoose.createConnection = () => {
            connectionCalls += 1;
            return validFixture.connection;
        };
        const result = await diagnostic.runApplicationSecurityIndexDiagnostic({
            args: ARGS,
            configuredUri: URI,
            dependencies: {
                validateApplicationTarget: () => { throw new Error("override was used"); },
                securityIndexSetup: {
                    prepareSecurityIndexSetup: () => ({ expected: [{ name: "attacker_index" }] })
                }
            }
        });
        assert.equal(result.status, "inspection complete");
        const checkedIndexes = result.collections.flatMap(({ expectedIndexes }) => expectedIndexes);
        assert.equal(checkedIndexes.length, 17);
        assert.ok(checkedIndexes.some(({ name }) => name === "student_verification_challenge_unique"));
        assert.equal(checkedIndexes.some(({ name }) => name === "attacker_index"), false);
        assert.equal(connectionCalls, 1);
        assert.equal(Object.hasOwn(diagnostic, "__testOnlyRunApplicationSecurityIndexDiagnostic"), false);
    } finally {
        mongoose.createConnection = originalCreateConnection;
    }
});

test("collection-list and index-list read failures make the overall status incomplete", async () => {
    for (const options of [
        { failListCollectionsFor: "students" },
        { failIndexesFor: "students" }
    ]) {
        const { fixture, result } = await runWithFixture(options);
        assert.equal(result.status, "incomplete");
        assert.ok(result.diagnostics.some(({ operation }) =>
            operation === (options.failListCollectionsFor ? "listCollections" : "listIndexes")
        ));
        assert.ok(fixture.events.some(({ type }) => type === "close"));
        assert.doesNotMatch(JSON.stringify(result), /sensitive driver detail/);
    }
});

test("unverifiable data preflight makes the overall status incomplete", async () => {
    const { result } = await runWithFixture({ failFindFor: "students" });
    assert.equal(result.status, "incomplete");
    assert.ok(result.collections.some((collection) =>
        collection.dataPreflight.some(({ status }) => status === "unable to verify")
    ));
    assert.doesNotMatch(JSON.stringify(result), /sensitive driver detail/);
});

test("connected database mismatch is incomplete and closes the diagnostic connection", async () => {
    const { fixture, result } = await runWithFixture({ databaseName: "unexpected" });
    assert.equal(result.status, "incomplete");
    assert.ok(result.diagnostics.some(({ operation }) => operation === "connectionOrInspection"));
    assert.equal(fixture.events.some(({ type }) => type === "listCollections"), false);
    assert.equal(fixture.events.at(-1).type, "close");
    assert.doesNotMatch(JSON.stringify(result), /sensitive driver detail/);
});

test("connection failure is incomplete, sanitized, and still attempts cleanup", async () => {
    const { fixture, result } = await runWithFixture({ failOpen: true });
    assert.equal(result.status, "incomplete");
    assert.ok(result.diagnostics.some(({ operation }) => operation === "connectionOrInspection"));
    assert.equal(fixture.events.at(-1).type, "close");
    assert.doesNotMatch(JSON.stringify(result), /sensitive driver detail/);
});

test("connection cleanup failure makes the overall status incomplete", async () => {
    const { fixture, result } = await runWithFixture({ failClose: true });
    assert.equal(result.status, "incomplete");
    assert.ok(result.diagnostics.some(({ operation }) => operation === "connectionCleanup"));
    assert.equal(fixture.events.at(-1).type, "close");
    assert.doesNotMatch(JSON.stringify(result), /sensitive driver detail/);
});

test("aggregation read failure is reported as unverifiable and incomplete", async () => {
    const { result } = await runWithFixture({ failAggregateFor: "students" });
    assert.equal(result.status, "incomplete");
    assert.ok(result.collections.some((collection) =>
        collection.dataPreflight.some(({ status }) => status === "unable to verify")
    ));
    assert.doesNotMatch(JSON.stringify(result), /sensitive driver detail/);
});
