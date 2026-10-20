const assert = require("node:assert/strict");
const { test } = require("node:test");
const { mongoose, validateTestUri, connectTestDatabase } = require("./helpers/testDatabase");

const APPROVED_HOST = "astu-batch1-test.example.mongodb.net";
const APPROVED_URI =
    `mongodb+srv://test-user:test-password@${APPROVED_HOST}/astu_batch1_test?retryWrites=true&w=majority`;

const withTestConfig = (config, callback) => {
    const { uri, appUri } = config;
    const host = Object.prototype.hasOwnProperty.call(config, "host") ? config.host : APPROVED_HOST;
    const original = {
        uri: process.env.ASTU_TEST_MONGODB_URI,
        host: process.env.ASTU_TEST_MONGODB_HOST,
        appUri: process.env.MONGODB_URI
    };
    try {
        if (uri === undefined) delete process.env.ASTU_TEST_MONGODB_URI;
        else process.env.ASTU_TEST_MONGODB_URI = uri;
        if (host === undefined) delete process.env.ASTU_TEST_MONGODB_HOST;
        else process.env.ASTU_TEST_MONGODB_HOST = host;
        if (appUri === undefined) delete process.env.MONGODB_URI;
        else process.env.MONGODB_URI = appUri;
        return callback();
    } finally {
        for (const [key, value] of [
            ["ASTU_TEST_MONGODB_URI", original.uri],
            ["ASTU_TEST_MONGODB_HOST", original.host],
            ["MONGODB_URI", original.appUri]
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

    await t.test("rejects an unapproved host before mongoose.connect can run", async () => {
        const originalConnect = mongoose.connect;
        const originalUri = process.env.ASTU_TEST_MONGODB_URI;
        const originalHost = process.env.ASTU_TEST_MONGODB_HOST;
        let connectCalled = false;
        mongoose.connect = async () => { connectCalled = true; };
        try {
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
        }
    });

    await t.test("rejects dbName overrides before mongoose.connect can run", async () => {
        const originalConnect = mongoose.connect;
        const originalUri = process.env.ASTU_TEST_MONGODB_URI;
        const originalHost = process.env.ASTU_TEST_MONGODB_HOST;
        const originalAppUri = process.env.MONGODB_URI;
        let connectCalled = false;
        mongoose.connect = async () => { connectCalled = true; };
        try {
            delete process.env.MONGODB_URI;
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
        }
    });

    assert.equal(mongoose.connection.readyState, 0,
        "URI validation must leave Mongoose disconnected and must not contact MongoDB");
});
