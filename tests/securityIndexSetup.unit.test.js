"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const setup = require("../services/securityIndexSetup");
const applicationSetup = require("../scripts/ensureApplicationSecurityIndexes");
const testSetup = require("../scripts/ensureSecurityIndexes");

const APP_HOST = "cluster0.fixture.mongodb.net";
const APP_URI = `mongodb+srv://fixture-user:fixture-secret@${APP_HOST}/express?retryWrites=true`;
const TEST_URI = `mongodb+srv://fixture-user:fixture-secret@${APP_HOST}/astu_batch1_test?retryWrites=true`;
const TEST_ARGS = [
    "--database", "astu_batch1_test",
    "--confirm-database", "astu_batch1_test",
    "--cluster-host", APP_HOST,
    "--confirm-cluster-host", APP_HOST
];
const APP_ARGS = [
    "--database", "express",
    "--confirm-database", "express",
    "--cluster-host", APP_HOST,
    "--confirm-cluster-host", APP_HOST
];

const makeConnectionStub = ({ duplicateOnAggregate = false } = {}) => {
    const events = [];
    const indexesByCollection = new Map(setup.MODEL_MODULES.map(({ collectionName }) => [
        collectionName,
        [{ name: "_id_", key: { _id: 1 }, v: 2 }]
    ]));
    const collections = new Map();

    for (const { collectionName } of setup.MODEL_MODULES) {
        const collection = {
            name: collectionName,
            async indexes() {
                events.push({ type: "indexes", collectionName });
                return indexesByCollection.get(collectionName);
            },
            find(filter, options) {
                return {
                    async *[Symbol.asyncIterator]() {
                        events.push({ type: "find", collectionName, filter, options });
                    }
                };
            },
            aggregate(pipeline, options) {
                return {
                    async toArray() {
                        events.push({ type: "aggregate", collectionName, pipeline, options });
                        return duplicateOnAggregate ? [{ count: 2 }] : [];
                    }
                };
            },
            async createIndex(key, options) {
                events.push({ type: "createIndex", collectionName, name: options.name });
                indexesByCollection.get(collectionName).push({ key, ...options, v: 2 });
                return options.name;
            }
        };
        collections.set(collectionName, collection);
    }

    const connection = {
        db: {
            listCollections({ name }) {
                return {
                    async next() {
                        events.push({ type: "listCollections", collectionName: name });
                        return { name, options: {} };
                    }
                };
            }
        },
        model(modelName, schema, collectionName) {
            return { modelName, schema, collection: collections.get(collectionName) };
        }
    };
    connection.name = undefined;
    connection.openUri = async (uri, options) => {
        events.push({ type: "openUri", options });
        connection.name = new URL(uri).pathname.slice(1);
        return connection;
    };
    connection.close = async () => { events.push({ type: "close" }); };
    return { connection, events };
};

const withRunnerDependencies = async (connection, callback) => {
    const originalEnvironment = {
        testUri: process.env.ASTU_TEST_MONGODB_URI,
        testHost: process.env.ASTU_TEST_MONGODB_HOST,
        applicationUri: process.env.MONGODB_URI,
        confirmDisposable: process.env.ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE
    };
    const originalCreateConnection = mongoose.createConnection;
    let createConnectionCalls = 0;
    process.env.ASTU_TEST_MONGODB_URI = TEST_URI;
    process.env.ASTU_TEST_MONGODB_HOST = APP_HOST;
    process.env.MONGODB_URI = APP_URI;
    process.env.ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE = "1";
    mongoose.createConnection = () => {
        createConnectionCalls += 1;
        return connection;
    };
    try {
        return await callback(() => createConnectionCalls);
    } finally {
        mongoose.createConnection = originalCreateConnection;
        for (const [key, value] of [
            ["ASTU_TEST_MONGODB_URI", originalEnvironment.testUri],
            ["ASTU_TEST_MONGODB_HOST", originalEnvironment.testHost],
            ["MONGODB_URI", originalEnvironment.applicationUri],
            ["ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE", originalEnvironment.confirmDisposable]
        ]) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
};

test("approved definitions exactly cover the imported schemas once", () => {
    const prepared = setup.prepareSecurityIndexSetup();
    const ids = prepared.expected.map(({ modelName, name }) => `${modelName}:${name}`);

    assert.equal(prepared.expected.length, 17);
    assert.equal(new Set(ids).size, 17);
    assert.deepEqual(
        prepared.expected.find(({ name }) => name === "student_verification_challenge_unique").key,
        { challengeId: 1 }
    );
    assert.deepEqual(
        prepared.expected.find(({ name }) => name === "student_verification_challenge_unique").options.partialFilterExpression,
        { challengeId: { $type: "string" } }
    );
});

test("application target requires matching express, astu_dev, or express_pilot and host confirmations", () => {
    const result = applicationSetup.validateApplicationTarget(APP_ARGS, APP_URI);
    assert.equal(result.databaseName, "express");
    assert.equal(result.clusterHost, APP_HOST);
    assert.equal(result.uri, APP_URI);

    const devUri = `mongodb+srv://fixture-user:fixture-secret@${APP_HOST}/astu_dev?retryWrites=true`;
    const devArgs = [
        "--database", "astu_dev",
        "--confirm-database", "astu_dev",
        "--cluster-host", APP_HOST,
        "--confirm-cluster-host", APP_HOST
    ];
    const devResult = applicationSetup.validateApplicationTarget(devArgs, devUri);
    assert.equal(devResult.databaseName, "astu_dev");
    assert.equal(devResult.clusterHost, APP_HOST);
    assert.equal(devResult.uri, devUri);

    const pilotUri = `mongodb+srv://fixture-user:fixture-secret@${APP_HOST}/express_pilot?retryWrites=true`;
    const pilotArgs = [
        "--database", "express_pilot",
        "--confirm-database", "express_pilot",
        "--cluster-host", APP_HOST,
        "--confirm-cluster-host", APP_HOST
    ];
    const pilotResult = applicationSetup.validateApplicationTarget(pilotArgs, pilotUri);
    assert.equal(pilotResult.databaseName, "express_pilot");
    assert.equal(pilotResult.clusterHost, APP_HOST);
    assert.equal(pilotResult.uri, pilotUri);

    assert.throws(() => applicationSetup.validateApplicationTarget([
        "--database", "astu_batch1_test",
        "--confirm-database", "astu_batch1_test",
        "--cluster-host", APP_HOST,
        "--confirm-cluster-host", APP_HOST
    ], APP_URI), /express/);
    assert.throws(() => applicationSetup.validateApplicationTarget([
        "--database", "unapproved_db",
        "--confirm-database", "unapproved_db",
        "--cluster-host", APP_HOST,
        "--confirm-cluster-host", APP_HOST
    ], `mongodb+srv://fixture-user:fixture-secret@${APP_HOST}/unapproved_db?retryWrites=true`));
    assert.throws(() => applicationSetup.validateApplicationTarget([
        ...APP_ARGS.slice(0, 5), "other.fixture.mongodb.net", ...APP_ARGS.slice(6)
    ], APP_URI));
    assert.throws(() => applicationSetup.validateApplicationTarget(APP_ARGS.slice(0, 6), APP_URI));
});

test("application target rejects database-path and dbName overrides", () => {
    assert.throws(() => applicationSetup.validateApplicationTarget(
        APP_ARGS,
        `mongodb+srv://fixture-user:fixture-secret@${APP_HOST}/other`
    ));
    assert.throws(() => applicationSetup.validateApplicationTarget(
        APP_ARGS,
        `mongodb+srv://fixture-user:fixture-secret@${APP_HOST}/express?dbName=other`
    ));
    assert.throws(() => applicationSetup.validateApplicationTarget(
        APP_ARGS,
        `mongodb+srv://fixture-user:fixture-secret@${APP_HOST}/express?dbName=express&DBNAME=other`
    ));
});

test("application target errors do not include URI credentials or hostname", () => {
    const privateUri = "mongodb+srv://private-user:private-password@private.example.mongodb.net/other";
    let caught;
    try {
        applicationSetup.validateApplicationTarget(APP_ARGS, privateUri);
    } catch (error) {
        caught = error;
    }

    assert.ok(caught instanceof setup.SecurityIndexSetupError);
    assert.doesNotMatch(caught.message, /private-user|private-password|private\.example/);
});

test("test setup still rejects application database confirmations", () => {
    assert.deepEqual(testSetup.getConfirmedTarget(TEST_ARGS).databaseName, "astu_batch1_test");
    assert.throws(() => testSetup.getConfirmedTarget(APP_ARGS));
});

test("shared setup completes all record and duplicate preflights before creating indexes", async () => {
    const prepared = setup.prepareSecurityIndexSetup();
    const { connection, events } = makeConnectionStub();

    const createdNames = await withRunnerDependencies(connection, () =>
        setup.runTestSecurityIndexSetup(TEST_ARGS, TEST_URI));
    const firstCreate = events.findIndex(({ type }) => type === "createIndex");
    assert.ok(firstCreate >= 0);
    assert.equal(createdNames.length, 17);
    assert.deepEqual(events.find(({ type }) => type === "openUri").options,
        { autoIndex: false, autoCreate: false });
    assert.equal(events.at(-1).type, "close");
    assert.equal(events.filter(({ type }) => type === "find").length, 17);
    assert.equal(
        events.slice(0, firstCreate).filter(({ type }) => type === "find").length,
        17
    );
    const uniqueIndexCount = prepared.expected.filter(({ options }) => options.unique === true).length;
    assert.equal(events.slice(0, firstCreate).filter(({ type }) => type === "aggregate").length, uniqueIndexCount);
    assert.equal(events.slice(firstCreate).some(({ type }) => type === "aggregate"), false);
});

test("a duplicate preflight failure prevents every index creation", async () => {
    const { connection, events } = makeConnectionStub({ duplicateOnAggregate: true });

    await withRunnerDependencies(connection, async () => {
        await assert.rejects(
            setup.runTestSecurityIndexSetup(TEST_ARGS, TEST_URI),
            setup.SecurityIndexSetupError
        );
    });
    assert.equal(events.some(({ type }) => type === "createIndex"), false);
});

test("an incompatible same-name index stops setup instead of being changed", () => {
    const prepared = setup.prepareSecurityIndexSetup();
    const expected = prepared.expected[0];
    const incompatible = [{
        name: expected.name,
        key: { linkedUser: -1 },
        unique: true,
        partialFilterExpression: expected.options.partialFilterExpression
    }];

    assert.throws(
        () => setup.findMissingIndexes(incompatible, [expected], undefined),
        setup.SecurityIndexSetupError
    );
});

test("there is no unguarded mutating export and unapproved callers cannot reach index creation", async () => {
    assert.equal(setup.runSecurityIndexSetup, undefined);

    const invalidFixture = makeConnectionStub();
    await withRunnerDependencies(invalidFixture.connection, async (getConnectCalls) => {
        await assert.rejects(
            setup.runTestSecurityIndexSetup(APP_ARGS, TEST_URI),
            setup.SecurityIndexSetupError
        );
        await assert.rejects(
            setup.runApplicationSecurityIndexSetup(TEST_ARGS, APP_URI),
            setup.SecurityIndexSetupError
        );
        assert.equal(getConnectCalls(), 0, "invalid target confirmation must fail before connection");
        assert.equal(invalidFixture.events.some(({ type }) => type === "createIndex"), false);
    });

    const applicationFixture = makeConnectionStub();
    await withRunnerDependencies(applicationFixture.connection, async (getConnectCalls) => {
        const created = await setup.runApplicationSecurityIndexSetup(APP_ARGS, APP_URI);
        assert.equal(created.length, 17);
        assert.equal(getConnectCalls(), 1);
        assert.deepEqual(applicationFixture.events.find(({ type }) => type === "openUri").options,
            { autoIndex: false, autoCreate: false });
        assert.equal(applicationFixture.events.at(-1).type, "close");
    });

    const wrongDatabaseFixture = makeConnectionStub();
    wrongDatabaseFixture.connection.openUri = async (_uri, options) => {
        wrongDatabaseFixture.events.push({ type: "openUri", options });
        wrongDatabaseFixture.connection.name = "not_the_confirmed_database";
        return wrongDatabaseFixture.connection;
    };
    await withRunnerDependencies(wrongDatabaseFixture.connection, async (getConnectCalls) => {
        await assert.rejects(
            setup.runTestSecurityIndexSetup(TEST_ARGS, TEST_URI),
            /connected database does not match/i
        );
        assert.equal(getConnectCalls(), 1);
        assert.equal(wrongDatabaseFixture.events.some(({ type }) => type === "createIndex"), false,
            "a connected database-name mismatch must fail before index creation");
        assert.equal(wrongDatabaseFixture.events.at(-1).type, "close");
    });
});

test("runApplicationSecurityIndexSetup accepts express_pilot and rejects unapproved databases", async () => {
    const pilotFixture = makeConnectionStub();
    const PILOT_HOST = APP_HOST;
    const PILOT_URI = `mongodb+srv://fixture-user:fixture-secret@${PILOT_HOST}/express_pilot?retryWrites=true`;
    const PILOT_ARGS = [
        "--database", "express_pilot",
        "--confirm-database", "express_pilot",
        "--cluster-host", PILOT_HOST,
        "--confirm-cluster-host", PILOT_HOST
    ];

    await withRunnerDependencies(pilotFixture.connection, async (getConnectCalls) => {
        process.env.MONGODB_URI = PILOT_URI;
        const created = await setup.runApplicationSecurityIndexSetup(PILOT_ARGS, PILOT_URI);
        assert.equal(created.length, 17);
        assert.equal(getConnectCalls(), 1);
        assert.deepEqual(pilotFixture.events.find(({ type }) => type === "openUri").options,
            { autoIndex: false, autoCreate: false });
        assert.equal(pilotFixture.events.at(-1).type, "close");
    });

    const unapprovedFixture = makeConnectionStub();
    const UNAPPROVED_URI = `mongodb+srv://fixture-user:fixture-secret@${PILOT_HOST}/unapproved_db?retryWrites=true`;
    const UNAPPROVED_ARGS = [
        "--database", "unapproved_db",
        "--confirm-database", "unapproved_db",
        "--cluster-host", PILOT_HOST,
        "--confirm-cluster-host", PILOT_HOST
    ];
    await withRunnerDependencies(unapprovedFixture.connection, async (getConnectCalls) => {
        process.env.MONGODB_URI = UNAPPROVED_URI;
        await assert.rejects(
            setup.runApplicationSecurityIndexSetup(UNAPPROVED_ARGS, UNAPPROVED_URI),
            setup.SecurityIndexSetupError
        );
        assert.equal(getConnectCalls(), 0);
        assert.equal(unapprovedFixture.events.some(({ type }) => type === "createIndex"), false);
    });
});
