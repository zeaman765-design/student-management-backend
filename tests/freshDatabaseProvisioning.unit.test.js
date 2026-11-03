"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const {
    APPLICATION_COLLECTIONS,
    CollectionInitializationError,
    validateTarget: validateCollectionTarget,
    runCollectionInitialization
} = require("../scripts/initializeApplicationCollections");
const {
    CORE_MODEL_MODULES,
    CORE_APPROVED_INDEXES,
    CoreIndexSetupError,
    validateTarget: validateCoreIndexTarget,
    runCoreIndexSetup,
    inspectIndexDescriptions
} = require("../scripts/ensureCoreRequiredIndexes");

const HOST = "cluster0.fixture.mongodb.net";
const APP_URI = `mongodb+srv://fixture-user:fixture-secret@${HOST}/express_pilot?retryWrites=true`;
const APP_ARGS = [
    "--database", "express_pilot",
    "--confirm-database", "express_pilot",
    "--cluster-host", HOST,
    "--confirm-cluster-host", HOST
];

const makeCollectionDbStub = ({ initialCollections = [] } = {}) => {
    const collections = new Map(initialCollections.map((c) => [c.name, { ...c }]));
    const events = [];

    const db = {
        databaseName: "express_pilot",
        listCollections(filter = {}, options = {}) {
            events.push({ type: "listCollections", filter, options });
            const list = [...collections.values()].filter((c) => {
                if (filter.name && c.name !== filter.name) return false;
                return true;
            });
            let index = 0;
            return {
                async toArray() { return list; },
                async next() { return list[index++] || null; },
                async hasNext() { return index < list.length; }
            };
        },
        async createCollection(name, options = {}) {
            events.push({ type: "createCollection", name, options });
            if (collections.has(name)) {
                throw new Error(`Collection ${name} already exists`);
            }
            const col = { name, options };
            collections.set(name, col);
            return col;
        }
    };

    const connection = {
        name: "express_pilot",
        db,
        readyState: 1,
        async openUri() { return connection; },
        async close() { events.push({ type: "close" }); }
    };

    return { connection, db, collections, events };
};

const makeCoreIndexStub = ({
    collectionsExist = true,
    existingIndexes = new Map(),
    duplicates = new Map()
} = {}) => {
    const events = [];
    const createdIndexes = new Map();

    const db = {
        databaseName: "express_pilot",
        listCollections(filter = {}) {
            return {
                async next() {
                    if (!collectionsExist) return null;
                    if (filter.name) {
                        return { name: filter.name, options: {} };
                    }
                    return null;
                }
            };
        },
        collection(collectionName) {
            return {
                collectionName,
                async indexes() {
                    events.push({ type: "indexes", collectionName });
                    const base = existingIndexes.get(collectionName) || [{ name: "_id_", key: { _id: 1 } }];
                    const created = createdIndexes.get(collectionName) || [];
                    return [...base, ...created];
                },
                aggregate(pipeline) {
                    events.push({ type: "aggregate", collectionName, pipeline });
                    const dupes = duplicates.get(collectionName) || [];
                    return {
                        async toArray() { return dupes; }
                    };
                },
                async createIndex(key, options) {
                    events.push({ type: "createIndex", collectionName, key, options });
                    if (!createdIndexes.has(collectionName)) {
                        createdIndexes.set(collectionName, []);
                    }
                    createdIndexes.get(collectionName).push({
                        name: options.name,
                        key,
                        unique: options.unique
                    });
                    return options.name;
                }
            };
        }
    };

    const connection = {
        name: "express_pilot",
        db,
        readyState: 1
    };

    return { connection, events, createdIndexes };
};

// ---------------------------------------------------------
// Phase B: Collection Initialization Tests
// ---------------------------------------------------------

test("APPLICATION_COLLECTIONS contains exactly the 16 verified application collections", () => {
    assert.equal(APPLICATION_COLLECTIONS.length, 16);
    assert.deepEqual([...APPLICATION_COLLECTIONS], [
        "academicyears",
        "auditlogs",
        "classes",
        "departments",
        "files",
        "lecturerinvitations",
        "organizationalunits",
        "permissions",
        "programs",
        "rolepermissions",
        "roles",
        "sections",
        "students",
        "studentverifications",
        "userroles",
        "users"
    ]);
});

test("validateCollectionTarget accepts express, astu_dev, and express_pilot with matching confirmations", () => {
    for (const dbName of ["express", "astu_dev", "express_pilot"]) {
        const uri = `mongodb+srv://fixture-user:fixture-secret@${HOST}/${dbName}?retryWrites=true`;
        const args = [
            "--database", dbName,
            "--confirm-database", dbName,
            "--cluster-host", HOST,
            "--confirm-cluster-host", HOST
        ];
        const result = validateCollectionTarget(args, uri);
        assert.equal(result.databaseName, dbName);
        assert.equal(result.clusterHost, HOST);
    }
});

test("validateCollectionTarget strictly rejects astu_batch1_test and unapproved targets", () => {
    const testUri = `mongodb+srv://fixture-user:fixture-secret@${HOST}/astu_batch1_test?retryWrites=true`;
    assert.throws(
        () => validateCollectionTarget([
            "--database", "astu_batch1_test",
            "--confirm-database", "astu_batch1_test",
            "--cluster-host", HOST,
            "--confirm-cluster-host", HOST
        ], testUri),
        CollectionInitializationError
    );

    const unapprovedUri = `mongodb+srv://fixture-user:fixture-secret@${HOST}/unknown_db?retryWrites=true`;
    assert.throws(
        () => validateCollectionTarget([
            "--database", "unknown_db",
            "--confirm-database", "unknown_db",
            "--cluster-host", HOST,
            "--confirm-cluster-host", HOST
        ], unapprovedUri),
        CollectionInitializationError
    );
});

test("validateCollectionTarget rejects mismatched confirmations, host mismatches, and overrides", () => {
    assert.throws(
        () => validateCollectionTarget([
            "--database", "express_pilot",
            "--confirm-database", "other_db",
            "--cluster-host", HOST,
            "--confirm-cluster-host", HOST
        ], APP_URI),
        CollectionInitializationError
    );

    assert.throws(
        () => validateCollectionTarget([
            "--database", "express_pilot",
            "--confirm-database", "express_pilot",
            "--cluster-host", HOST,
            "--confirm-cluster-host", "other.host.invalid"
        ], APP_URI),
        CollectionInitializationError
    );

    assert.throws(
        () => validateCollectionTarget(
            APP_ARGS,
            `mongodb+srv://fixture-user:fixture-secret@${HOST}/express_pilot?dbName=other`
        ),
        CollectionInitializationError
    );
});

test("runCollectionInitialization creates all 16 collections on a fresh database", async () => {
    // Database starts with only 'pilot_setup'
    const stub = makeCollectionDbStub({
        initialCollections: [{ name: "pilot_setup", options: {} }]
    });

    const result = await runCollectionInitialization(stub.connection);
    assert.equal(result.totalApproved, 16);
    assert.equal(result.alreadyExisted, 0);
    assert.equal(result.created.length, 16);

    const createEvents = stub.events.filter((e) => e.type === "createCollection");
    assert.equal(createEvents.length, 16);
    for (const event of createEvents) {
        assert.deepEqual(event.options, { collation: { locale: "simple" } });
    }

    // Verify 'pilot_setup' was never touched or dropped
    assert.ok(stub.collections.has("pilot_setup"));
    // Verify all 16 now exist
    for (const name of APPLICATION_COLLECTIONS) {
        assert.ok(stub.collections.has(name));
    }
});

test("runCollectionInitialization is idempotent and safe to repeat", async () => {
    const existing = APPLICATION_COLLECTIONS.map((name) => ({
        name,
        options: { collation: { locale: "simple" } }
    }));
    const stub = makeCollectionDbStub({ initialCollections: existing });

    const result = await runCollectionInitialization(stub.connection);
    assert.equal(result.totalApproved, 16);
    assert.equal(result.alreadyExisted, 16);
    assert.equal(result.created.length, 0);

    const createEvents = stub.events.filter((e) => e.type === "createCollection");
    assert.equal(createEvents.length, 0);
});

test("runCollectionInitialization rejects collections with unsupported collation", async () => {
    const existing = [{
        name: "users",
        options: { collation: { locale: "tr", strength: 2 } }
    }];
    const stub = makeCollectionDbStub({ initialCollections: existing });

    await assert.rejects(
        () => runCollectionInitialization(stub.connection),
        /unsupported default collation/
    );
});

// ---------------------------------------------------------
// Phase C: Core Required Indexes Tests
// ---------------------------------------------------------

test("CORE_APPROVED_INDEXES covers exactly User email, Class name_academicYear, and Section name_class", () => {
    assert.equal(CORE_APPROVED_INDEXES.length, 3);
    assert.deepEqual(
        CORE_APPROVED_INDEXES.map((idx) => `${idx.modelName}:${idx.name}`),
        ["User:email_1", "Class:name_1_academicYear_1", "Section:name_1_class_1"]
    );
    for (const idx of CORE_APPROVED_INDEXES) {
        assert.equal(idx.options.unique, true);
    }
});

test("validateCoreIndexTarget enforces approved databases and host matching", () => {
    const result = validateCoreIndexTarget(APP_ARGS, APP_URI);
    assert.equal(result.databaseName, "express_pilot");
    assert.equal(result.clusterHost, HOST);

    assert.throws(
        () => validateCoreIndexTarget(APP_ARGS, `mongodb+srv://fixture-user:fixture-secret@other.host/express_pilot`),
        CoreIndexSetupError
    );
});

test("runCoreIndexSetup creates all three core required indexes on empty collections", async () => {
    const stub = makeCoreIndexStub({ collectionsExist: true });

    const result = await runCoreIndexSetup(stub.connection);
    assert.equal(result.totalApproved, 3);
    assert.equal(result.alreadyExisted, 0);
    assert.equal(result.created.length, 3);
    assert.deepEqual(result.created, [
        "email_1",
        "name_1_academicYear_1",
        "name_1_class_1"
    ]);

    const creates = stub.events.filter((e) => e.type === "createIndex");
    assert.equal(creates.length, 3);
    assert.equal(creates[0].options.unique, true);
    assert.equal(creates[1].options.unique, true);
    assert.equal(creates[2].options.unique, true);
});

test("runCoreIndexSetup is idempotent when indexes already exist", async () => {
    const existing = new Map([
        ["users", [
            { name: "_id_", key: { _id: 1 } },
            { name: "email_1", key: { email: 1 }, unique: true }
        ]],
        ["classes", [
            { name: "_id_", key: { _id: 1 } },
            { name: "name_1_academicYear_1", key: { name: 1, academicYear: 1 }, unique: true }
        ]],
        ["sections", [
            { name: "_id_", key: { _id: 1 } },
            { name: "name_1_class_1", key: { name: 1, class: 1 }, unique: true }
        ]]
    ]);

    const stub = makeCoreIndexStub({ collectionsExist: true, existingIndexes: existing });
    const result = await runCoreIndexSetup(stub.connection);
    assert.equal(result.totalApproved, 3);
    assert.equal(result.alreadyExisted, 3);
    assert.equal(result.created.length, 0);

    const creates = stub.events.filter((e) => e.type === "createIndex");
    assert.equal(creates.length, 0);
});

test("runCoreIndexSetup fails safely when a collection is missing", async () => {
    const stub = makeCoreIndexStub({ collectionsExist: false });

    await assert.rejects(
        () => runCoreIndexSetup(stub.connection),
        /A required core collection is missing/
    );
});

test("runCoreIndexSetup fails safely on conflicting index options without modifying it", async () => {
    const conflicting = new Map([
        ["users", [
            { name: "_id_", key: { _id: 1 } },
            // Conflicting: non-unique email_1
            { name: "email_1", key: { email: 1 }, unique: false }
        ]]
    ]);

    const stub = makeCoreIndexStub({ collectionsExist: true, existingIndexes: conflicting });
    await assert.rejects(
        () => runCoreIndexSetup(stub.connection),
        /has conflicting unique option/
    );

    const creates = stub.events.filter((e) => e.type === "createIndex");
    assert.equal(creates.length, 0, "Conflicting index must not be modified or replaced");
});

test("runCoreIndexSetup preflight stops index creation if duplicate data exists", async () => {
    const duplicates = new Map([
        ["users", [{ count: 2 }]]
    ]);

    const stub = makeCoreIndexStub({ collectionsExist: true, duplicates });
    await assert.rejects(
        () => runCoreIndexSetup(stub.connection),
        /Duplicate data exists in users/
    );

    const creates = stub.events.filter((e) => e.type === "createIndex");
    assert.equal(creates.length, 0, "Index creation must be prevented if duplicates exist");
});

