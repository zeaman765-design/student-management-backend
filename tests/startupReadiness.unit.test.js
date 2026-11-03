const assert = require("node:assert/strict");
const { test } = require("node:test");
const { EventEmitter } = require("node:events");
// Startup dependencies are injected below; keep this unit file independent of
// local environment files when importing the application module.
require("dotenv").config = () => ({});
const { startServer } = require("../index");
const { createConnectDB } = require("../config/db");
const AcademicYear = require("../models/AcademicYear");

const dependencies = (events, overrides = {}) => ({
    environment: {
        MONGODB_URI: "mongodb://127.0.0.1:27017/astu_offline_test",
        JWT_SECRET: "ASTU-offline-test-secret-6e23ac1f72d0b53c9a",
        NODE_ENV: "test"
    },
    connect: async () => { events.push("connect"); },
    checkAcademicYearIndexes: async () => { events.push("academic indexes"); return []; },
    checkOrganizationalIndexes: async () => { events.push("organizational indexes"); return []; },
    checkRequiredIndexes: async () => { events.push("required indexes"); return []; },
    checkSecurityIndexes: async () => { events.push("security indexes"); return []; },
    checkAuthorization: async () => { events.push("authorization data"); return []; },
    checkStudentVerificationReadiness: async () => { events.push("student verification readiness"); return ["Not explicitly provisioned."]; },
    listen: (_port, callback) => { events.push("listen"); callback?.(); return { listening: true }; },
    logger: { error() {}, log() {} },
    ...overrides
});

test("startup awaits connection and each readiness check before listening", async () => {
    const events = [];
    const result = await startServer(dependencies(events));
    assert.deepEqual(events, [
        "connect", "academic indexes", "organizational indexes", "required indexes",
        "security indexes", "authorization data", "student verification readiness", "listen"
    ]);
    assert.deepEqual(result.readiness, {
        mongodbConnected: true,
        requiredIndexesReady: true,
        academicYearIndexesReady: true,
        organizationalIndexesReady: true,
        securityIndexesReady: true,
        authorizationReady: true,
        studentVerificationReady: false,
        applicationReady: true
    });
});

test("missing critical indexes prevent the listener from opening", async () => {
    const events = [];
    await assert.rejects(startServer(dependencies(events, {
        checkRequiredIndexes: async () => { events.push("required indexes"); return ["User.email_1 is missing."]; }
    })), (error) => {
        assert.equal(error.name, "RequiredIndexReadinessError");
        assert.equal(error.readiness.applicationReady, false);
        assert.equal(error.readiness.requiredIndexesReady, false);
        return true;
    });
    assert.equal(events.includes("listen"), false);
    assert.ok(events.indexOf("authorization data") > events.indexOf("required indexes"));
});

test("academic-year and organizational integrity failures prevent the listener from opening", async (t) => {
    for (const [label, override] of [
        ["academic-year", { checkAcademicYearIndexes: async () => ["AcademicYear.name_1 is missing."] }],
        ["organizational", { checkOrganizationalIndexes: async () => ["Department codes are not safe."] }]
    ]) {
        await t.test(`${label} failure`, async () => {
            const events = [];
            await assert.rejects(startServer(dependencies(events, override)), (error) => {
                assert.equal(error.name, "RequiredIndexReadinessError");
                assert.equal(error.readiness.applicationReady, false);
                assert.equal(error.readiness.requiredIndexesReady, true);
                assert.equal(error.readiness.academicYearIndexesReady, label !== "academic-year");
                assert.equal(error.readiness.organizationalIndexesReady, label !== "organizational");
                return true;
            });
            assert.equal(events.includes("listen"), false);
        });
    }
});

test("security readiness failures are reported while permission gates remain responsible for sensitive routes", async () => {
    const events = [];
    const result = await startServer(dependencies(events, {
        checkSecurityIndexes: async () => { events.push("security indexes"); return ["Security indexes are incomplete."]; },
        checkAuthorization: async () => { events.push("authorization data"); return ["Authorization data is unavailable."]; }
    }));
    assert.equal(result.readiness.securityIndexesReady, false);
    assert.equal(result.readiness.authorizationReady, false);
    assert.equal(result.readiness.applicationReady, true);
    assert.equal(result.readiness.studentVerificationReady, false);
    assert.ok(events.includes("listen"));
});

test("startup diagnostics do not log raw readiness error details", async () => {
    const events = [];
    const logger = { error: (...args) => events.push(args), log() {} };
    await startServer(dependencies(events, {
        logger,
        checkSecurityIndexes: async () => ["C:\\private\\db-path; password=secret"],
        checkAuthorization: async () => ["raw token=private-token"]
    }));
    const diagnostics = JSON.stringify(events);
    assert.doesNotMatch(diagnostics, /C:\\private|password=secret|private-token|raw token/);
    assert.match(diagnostics, /issueCount/);
});

test("connection failure stops startup before any readiness check or listener", async () => {
    const events = [];
    await assert.rejects(startServer(dependencies(events, {
        connect: async () => { events.push("connect"); throw new Error("connection failed"); }
    })), /connection failed/);
    assert.deepEqual(events, ["connect"]);
});

test("invalid runtime configuration stops startup before connecting or listening", async (t) => {
    await t.test("missing JWT secret", async () => {
        const events = [];
        const options = dependencies(events, { environment: {
            MONGODB_URI: "mongodb://127.0.0.1:27017/astu_offline_test",
            JWT_SECRET: ""
        } });
        await assert.rejects(startServer(options), /JWT_SECRET/);
        assert.deepEqual(events, []);
    });
    await t.test("placeholder Mongo URI", async () => {
        const events = [];
        const options = dependencies(events, { environment: {
            MONGODB_URI: "replace_me",
            JWT_SECRET: "ASTU-offline-test-secret-6e23ac1f72d0b53c9a"
        } });
        await assert.rejects(startServer(options), /MONGODB_URI/);
        assert.deepEqual(events, []);
    });
});

test("listener bind failure is observed as an application startup failure", async () => {
    const events = [];
    await assert.rejects(startServer(dependencies(events, {
        listen: () => {
            events.push("listen");
            const server = new EventEmitter();
            process.nextTick(() => server.emit("error", new Error("port unavailable")));
            return server;
        }
    })), /port unavailable/);
    assert.equal(events.at(-1), "listen");
});

test("connection setup propagates safe errors without exposing the URI or driver message", async (t) => {
    let connectCalls = 0;
    const connected = [];
    const connect = createConnectDB({
        mongooseClient: { connect: async (uri, options) => {
            connectCalls += 1;
            assert.equal(uri, "mongodb://private.invalid/test");
            assert.deepEqual(options, { autoIndex: false });
            throw new Error("driver leaked detail");
        } },
        uri: "mongodb://private.invalid/test",
        onConnected: () => connected.push(true)
    });
    await assert.rejects(connect(), (error) => {
        assert.equal(error.name, "MongoConnectionError");
        assert.equal(error.message, "MongoDB connection failed");
        assert.equal(error.cause.message, "driver leaked detail");
        assert.doesNotMatch(error.message, /private\.example|driver leaked detail/);
        return true;
    });
    assert.equal(connectCalls, 1);
    assert.deepEqual(connected, []);

    let missingUriConnectCalls = 0;
    const missingUri = createConnectDB({
        mongooseClient: { connect: async () => { missingUriConnectCalls += 1; } },
        uri: ""
    });
    await assert.rejects(missingUri(), /MONGODB_URI is not configured/);
    assert.equal(missingUriConnectCalls, 0);
});

test("AcademicYear read-only index readiness resets flags and never creates indexes", async (t) => {
    const actualIndexes = [
        { name: "_id_", key: { _id: 1 } },
        { name: "name_1", key: { name: 1 }, unique: true },
        { name: "one_current_academic_year", key: { isCurrent: 1 }, unique: true, partialFilterExpression: { isCurrent: true } }
    ];
    await t.test("multiple current years mark only the current-year guard unready", async () => {
        let createIndexCalls = 0;
        const fake = {
            modelName: AcademicYear.modelName,
            schema: AcademicYear.schema,
            collection: {
                name: AcademicYear.collection.name,
                indexes: async () => actualIndexes,
                createIndex: async () => { createIndexCalls += 1; }
            },
            nameIndexReady: true,
            currentYearIndexReady: true,
            countDocuments: async (filter = {}) => filter.isCurrent ? 2 : 3,
            aggregate: async () => []
        };
        const issues = await AcademicYear.checkSafeIndexes.call(fake);
        assert.ok(issues.some((issue) => /Multiple academic years are marked current/.test(issue)));
        assert.equal(fake.nameIndexReady, true);
        assert.equal(fake.currentYearIndexReady, false);
        assert.equal(createIndexCalls, 0);
    });

    await t.test("count failure produces a sanitized blocker and leaves both flags false", async () => {
        const fake = {
            modelName: AcademicYear.modelName,
            schema: AcademicYear.schema,
            collection: { name: AcademicYear.collection.name, indexes: async () => actualIndexes },
            nameIndexReady: true,
            currentYearIndexReady: true,
            countDocuments: async () => { throw new Error("read failed"); }
        };
        const issues = await AcademicYear.checkSafeIndexes.call(fake);
        assert.ok(issues.includes("AcademicYear data integrity could not be verified."));
        assert.doesNotMatch(issues.join(" "), /read failed/);
        assert.equal(fake.nameIndexReady, false);
        assert.equal(fake.currentYearIndexReady, false);
    });
});

test("startServer binds to PORT supplied through the environment", async () => {
    let capturedPort;
    const events = [];
    await startServer(dependencies(events, {
        environment: {
            MONGODB_URI: "mongodb://127.0.0.1:27017/astu_offline_test",
            JWT_SECRET: "ASTU-offline-test-secret-6e23ac1f72d0b53c9a",
            NODE_ENV: "production",
            PORT: "8080"
        },
        listen: (listenPort, callback) => {
            capturedPort = listenPort;
            callback?.();
            return { listening: true };
        }
    }));
    assert.equal(capturedPort, "8080");
});

test("startServer defaults to port 3000 when PORT is absent from environment", async () => {
    let capturedPort;
    const events = [];
    await startServer(dependencies(events, {
        environment: {
            MONGODB_URI: "mongodb://127.0.0.1:27017/astu_offline_test",
            JWT_SECRET: "ASTU-offline-test-secret-6e23ac1f72d0b53c9a",
            NODE_ENV: "production"
        },
        listen: (listenPort, callback) => {
            capturedPort = listenPort;
            callback?.();
            return { listening: true };
        }
    }));
    assert.equal(capturedPort, 3000);
});

test("startServer accepts explicit port override in dependencies", async () => {
    let capturedPort;
    const events = [];
    await startServer(dependencies(events, {
        port: 5000,
        listen: (listenPort, callback) => {
            capturedPort = listenPort;
            callback?.();
            return { listening: true };
        }
    }));
    assert.equal(capturedPort, 5000);
});

