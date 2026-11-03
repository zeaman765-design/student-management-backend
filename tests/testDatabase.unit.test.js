const assert = require("node:assert/strict");
const { test } = require("node:test");
const { mongoose, validateTestUri, connectTestDatabase, stopAuditTracking } = require("./helpers/testDatabase");

const APPROVED_HOST = "astu-batch1-test.example.mongodb.net";
const APPROVED_URI =
    `mongodb+srv://test-user:test-password@${APPROVED_HOST}/astu_batch1_test?retryWrites=true&w=majority`;

const withTestConfig = (config, callback) => {
    const { uri, appUri } = config;
    const host = Object.prototype.hasOwnProperty.call(config, "host") ? config.host : APPROVED_HOST;
    const confirmDisposable = Object.prototype.hasOwnProperty.call(config, "confirmDisposable")
        ? config.confirmDisposable
        : "1";
    const original = {
        uri: process.env.ASTU_TEST_MONGODB_URI,
        host: process.env.ASTU_TEST_MONGODB_HOST,
        appUri: process.env.MONGODB_URI,
        confirmDisposable: process.env.ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE
    };
    try {
        if (uri === undefined) delete process.env.ASTU_TEST_MONGODB_URI;
        else process.env.ASTU_TEST_MONGODB_URI = uri;
        if (host === undefined) delete process.env.ASTU_TEST_MONGODB_HOST;
        else process.env.ASTU_TEST_MONGODB_HOST = host;
        if (appUri === undefined) delete process.env.MONGODB_URI;
        else process.env.MONGODB_URI = appUri;
        if (confirmDisposable === undefined) delete process.env.ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE;
        else process.env.ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE = confirmDisposable;
        return callback();
    } finally {
        for (const [key, value] of [
            ["ASTU_TEST_MONGODB_URI", original.uri],
            ["ASTU_TEST_MONGODB_HOST", original.host],
            ["MONGODB_URI", original.appUri],
            ["ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE", original.confirmDisposable]
        ]) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
};

test("test URI validation is scoped to the approved Atlas test target and does not connect", async (t) => {
    assert.equal(mongoose.connection.readyState, 0, "Unit test process must begin disconnected");

    await t.test("accepts a valid Atlas URI for the explicitly approved test host and database", () => {
        withTestConfig({ uri: APPROVED_URI }, () => assert.equal(validateTestUri(), APPROVED_URI));
    });

    const invalidUris = [
        ["wrong database", APPROVED_URI.replace("/astu_batch1_test?", "/astu?")],
        ["dbName override", APPROVED_URI + "&dbName=other_database"],
        ["case-insensitive dbName override", APPROVED_URI + "&DBNAME=other_database"],
        ["repeated dbName overrides", APPROVED_URI + "&dbName=astu_batch1_test&DBNAME=other_database"],
        ["encoded dbName override", APPROVED_URI + "&%64bName=other_database"],
        ["unapproved host", APPROVED_URI.replace(APPROVED_HOST, "production.example.mongodb.net")],
        ["non-Atlas host", APPROVED_URI.replace(APPROVED_HOST, "localhost")],
        ["explicit port", APPROVED_URI.replace(".mongodb.net/", ".mongodb.net:27017/")],
        ["non-SRV scheme", APPROVED_URI.replace("mongodb+srv://", "mongodb://")],
        ["wrong test hostname configuration", APPROVED_URI]
    ];

    for (const [description, uri] of invalidUris) {
        await t.test(`rejects ${description}`, () => {
            const host = description === "wrong test hostname configuration"
                ? "another-test.example.mongodb.net" : APPROVED_HOST;
            withTestConfig({ uri, host }, () => assert.throws(validateTestUri));
        });
    }

    await t.test("rejects a missing test URI instead of falling back to the application URI", () => {
        withTestConfig({ uri: undefined, appUri: APPROVED_URI }, () => assert.throws(validateTestUri));
    });

    await t.test("rejects a URI identical to the application URI", () => {
        withTestConfig({ uri: APPROVED_URI, appUri: APPROVED_URI }, () => assert.throws(validateTestUri));
    });

    await t.test("rejects different URI strings with the same effective application database and host", () => {
        const equivalentApplicationTarget =
            `mongodb+srv://application-user:application-password@${APPROVED_HOST}/astu%5Fbatch1_test?appName=application&retryWrites=true`;
        withTestConfig({ uri: APPROVED_URI, appUri: equivalentApplicationTarget }, () => {
            assert.notEqual(APPROVED_URI, equivalentApplicationTarget);
            assert.throws(validateTestUri, /application's database and host/);
        });
    });

    await t.test("fails closed when the application URI target cannot be parsed", () => {
        withTestConfig({ uri: APPROVED_URI, appUri: "not-a-mongodb-uri" }, () => {
            assert.throws(validateTestUri, /cannot be safely compared/);
        });
    });

    await t.test("requires an explicit approved hostname", () => {
        withTestConfig({ uri: APPROVED_URI, host: undefined }, () => assert.throws(validateTestUri));
    });

    await t.test("rejects when ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE is not 1", () => {
        for (const invalid of [undefined, "", "0", "true", "yes", "2"]) {
            withTestConfig({ uri: APPROVED_URI, confirmDisposable: invalid }, () => {
                assert.throws(validateTestUri, /ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE=1 is required/);
            });
        }
    });

    await t.test("rejects missing disposable database authorization before mongoose.connect can run", async () => {
        const originalConnect = mongoose.connect;
        const originalUri = process.env.ASTU_TEST_MONGODB_URI;
        const originalHost = process.env.ASTU_TEST_MONGODB_HOST;
        const originalConfirm = process.env.ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE;
        let connectCalled = false;
        mongoose.connect = async () => { connectCalled = true; };
        try {
            delete process.env.ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE;
            process.env.ASTU_TEST_MONGODB_URI = APPROVED_URI;
            process.env.ASTU_TEST_MONGODB_HOST = APPROVED_HOST;
            await assert.rejects(connectTestDatabase, /ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE=1 is required/);
            assert.equal(connectCalled, false, "disposable database confirmation must precede every connection attempt");
        } finally {
            mongoose.connect = originalConnect;
            if (originalUri === undefined) delete process.env.ASTU_TEST_MONGODB_URI;
            else process.env.ASTU_TEST_MONGODB_URI = originalUri;
            if (originalHost === undefined) delete process.env.ASTU_TEST_MONGODB_HOST;
            else process.env.ASTU_TEST_MONGODB_HOST = originalHost;
            if (originalConfirm === undefined) delete process.env.ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE;
            else process.env.ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE = originalConfirm;
        }
    });

    await t.test("rejects an unapproved host before mongoose.connect can run", async () => {
        const originalConnect = mongoose.connect;
        const originalUri = process.env.ASTU_TEST_MONGODB_URI;
        const originalHost = process.env.ASTU_TEST_MONGODB_HOST;
        const originalConfirm = process.env.ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE;
        let connectCalled = false;
        mongoose.connect = async () => { connectCalled = true; };
        try {
            process.env.ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE = "1";
            process.env.ASTU_TEST_MONGODB_URI = APPROVED_URI.replace(APPROVED_HOST, "unapproved.example.mongodb.net");
            process.env.ASTU_TEST_MONGODB_HOST = APPROVED_HOST;
            await assert.rejects(connectTestDatabase);
            assert.equal(connectCalled, false, "URI validation must precede every connection attempt");
        } finally {
            mongoose.connect = originalConnect;
            if (originalUri === undefined) delete process.env.ASTU_TEST_MONGODB_URI;
            else process.env.ASTU_TEST_MONGODB_URI = originalUri;
            if (originalHost === undefined) delete process.env.ASTU_TEST_MONGODB_HOST;
            else process.env.ASTU_TEST_MONGODB_HOST = originalHost;
            if (originalConfirm === undefined) delete process.env.ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE;
            else process.env.ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE = originalConfirm;
        }
    });

    await t.test("rejects dbName overrides before mongoose.connect can run", async () => {
        const originalConnect = mongoose.connect;
        const originalUri = process.env.ASTU_TEST_MONGODB_URI;
        const originalHost = process.env.ASTU_TEST_MONGODB_HOST;
        const originalAppUri = process.env.MONGODB_URI;
        const originalConfirm = process.env.ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE;
        let connectCalled = false;
        mongoose.connect = async () => { connectCalled = true; };
        try {
            delete process.env.MONGODB_URI;
            process.env.ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE = "1";
            process.env.ASTU_TEST_MONGODB_HOST = APPROVED_HOST;
            for (const override of [
                "dbName=other_database",
                "DBNAME=other_database",
                "dbName=astu_batch1_test&DBNAME=other_database",
                "%64bName=other_database"
            ]) {
                process.env.ASTU_TEST_MONGODB_URI = `${APPROVED_URI}&${override}`;
                await assert.rejects(connectTestDatabase);
            }
            assert.equal(connectCalled, false, "database override validation must precede every connection attempt");
        } finally {
            mongoose.connect = originalConnect;
            if (originalUri === undefined) delete process.env.ASTU_TEST_MONGODB_URI;
            else process.env.ASTU_TEST_MONGODB_URI = originalUri;
            if (originalHost === undefined) delete process.env.ASTU_TEST_MONGODB_HOST;
            else process.env.ASTU_TEST_MONGODB_HOST = originalHost;
            if (originalAppUri === undefined) delete process.env.MONGODB_URI;
            else process.env.MONGODB_URI = originalAppUri;
            if (originalConfirm === undefined) delete process.env.ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE;
            else process.env.ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE = originalConfirm;
        }
    });

    assert.equal(mongoose.connection.readyState, 0,
        "URI validation must leave Mongoose disconnected and must not contact MongoDB");
});

test("connectTestDatabase enforces replica-set topology, session support, and wire version", async (t) => {
    assert.equal(mongoose.connection.readyState, 0, "Unit test process must begin disconnected");

    const originalConnect = mongoose.connect;
    const originalDisconnect = mongoose.disconnect;
    const originalUri = process.env.ASTU_TEST_MONGODB_URI;
    const originalHost = process.env.ASTU_TEST_MONGODB_HOST;
    const originalConfirm = process.env.ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE;
    const originalDb = mongoose.connection.db;
    const originalName = mongoose.connection.name;
    const originalCount = mongoose.Model.countDocuments;

    const setupMockEnvironment = (helloResponse) => {
        process.env.ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE = "1";
        process.env.ASTU_TEST_MONGODB_URI = APPROVED_URI;
        process.env.ASTU_TEST_MONGODB_HOST = APPROVED_HOST;

        let disconnectCalled = false;
        mongoose.connect = async () => { };
        mongoose.disconnect = async () => { disconnectCalled = true; };
        mongoose.connection.name = "astu_batch1_test";
        mongoose.connection.db = {
            admin: () => ({
                command: async (cmd) => {
                    if (cmd.hello === 1) return helloResponse;
                    throw new Error(`Unexpected admin command: ${JSON.stringify(cmd)}`);
                }
            })
        };
        return {
            wasDisconnected: () => disconnectCalled
        };
    };

    const cleanupMockEnvironment = () => {
        mongoose.connect = originalConnect;
        mongoose.disconnect = originalDisconnect;
        mongoose.connection.name = originalName;
        mongoose.connection.db = originalDb;
        mongoose.Model.countDocuments = originalCount;
        if (originalUri === undefined) delete process.env.ASTU_TEST_MONGODB_URI;
        else process.env.ASTU_TEST_MONGODB_URI = originalUri;
        if (originalHost === undefined) delete process.env.ASTU_TEST_MONGODB_HOST;
        else process.env.ASTU_TEST_MONGODB_HOST = originalHost;
        if (originalConfirm === undefined) delete process.env.ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE;
        else process.env.ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE = originalConfirm;
    };

    await t.test("accepts a replica-set topology with sessions and required wire version", async () => {
        const mock = setupMockEnvironment({
            setName: "rs0",
            logicalSessionTimeoutMinutes: 30,
            maxWireVersion: 13
        });
        mongoose.Model.countDocuments = async () => 0;
        try {
            await assert.doesNotReject(connectTestDatabase);
            assert.equal(mock.wasDisconnected(), false, "disconnect must not be called on success");
        } finally {
            stopAuditTracking();
            cleanupMockEnvironment();
        }
    });

    await t.test("rejects a sharded-cluster topology without setName", async () => {
        const mock = setupMockEnvironment({
            msg: "isdbgrid",
            logicalSessionTimeoutMinutes: 30,
            maxWireVersion: 13
        });
        try {
            await assert.rejects(
                connectTestDatabase,
                /Refusing to run unless MongoDB reports a replica-set topology/
            );
            assert.equal(mock.wasDisconnected(), true, "disconnect must be called on topology failure");
        } finally {
            cleanupMockEnvironment();
        }
    });

    await t.test("rejects a standalone server topology", async () => {
        const mock = setupMockEnvironment({
            logicalSessionTimeoutMinutes: 30,
            maxWireVersion: 13
        });
        try {
            await assert.rejects(
                connectTestDatabase,
                /Refusing to run unless MongoDB reports a replica-set topology/
            );
            assert.equal(mock.wasDisconnected(), true, "disconnect must be called on standalone failure");
        } finally {
            cleanupMockEnvironment();
        }
    });

    await t.test("rejects empty or non-string setName", async () => {
        for (const invalidName of ["", null, undefined, 123]) {
            const mock = setupMockEnvironment({
                setName: invalidName,
                logicalSessionTimeoutMinutes: 30,
                maxWireVersion: 13
            });
            try {
                await assert.rejects(
                    connectTestDatabase,
                    /Refusing to run unless MongoDB reports a replica-set topology/
                );
                assert.equal(mock.wasDisconnected(), true);
            } finally {
                cleanupMockEnvironment();
            }
        }
    });

    await t.test("rejects missing logical session timeout support", async () => {
        const mock = setupMockEnvironment({
            setName: "rs0",
            maxWireVersion: 13
        });
        try {
            await assert.rejects(
                connectTestDatabase,
                /Refusing to run unless MongoDB sessions are available for transactions/
            );
            assert.equal(mock.wasDisconnected(), true);
        } finally {
            cleanupMockEnvironment();
        }
    });

    await t.test("rejects wire version below 7", async () => {
        const mock = setupMockEnvironment({
            setName: "rs0",
            logicalSessionTimeoutMinutes: 30,
            maxWireVersion: 6
        });
        try {
            await assert.rejects(
                connectTestDatabase,
                /Refusing to run unless MongoDB supports multi-document transactions/
            );
            assert.equal(mock.wasDisconnected(), true);
        } finally {
            cleanupMockEnvironment();
        }
    });

    assert.equal(mongoose.connection.readyState, 0,
        "Mock topology verification must leave Mongoose disconnected");
});
