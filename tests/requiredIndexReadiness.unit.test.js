const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const User = require("../models/User");
const Class = require("../models/Class");
const Section = require("../models/Section");
const File = require("../models/File");
const {
    checkRequiredIndexReadiness,
    areRequiredIndexesReady,
    expectedIndexDescriptions
} = require("../services/requiredIndexReadiness");

const asActualIndexes = (Model) => expectedIndexDescriptions(Model).map(([key, options]) => ({
    name: options.name,
    key,
    ...Object.fromEntries(Object.entries(options).filter(([name]) => name !== "name"))
}));

test("User, Class, Section, and File indexes are explicitly checked and not auto-created", async () => {
    for (const Model of [User, Class, Section, File]) {
        assert.equal(Model.schema.options.autoIndex, false, `${Model.modelName} must not build indexes implicitly`);
    }

    const models = [User, Class, Section, File].map((Model) => ({
        modelName: Model.modelName,
        schema: Model.schema,
        collection: { indexes: async () => asActualIndexes(Model) }
    }));
    assert.deepEqual(await checkRequiredIndexReadiness({ models, connectionReadyState: 1 }), []);
    assert.equal(areRequiredIndexesReady(), true);
    assert.equal(mongoose.connection.readyState, 0, "Readiness tests must not connect to MongoDB");
});

test("required index readiness fails closed on missing, incompatible, or unreadable indexes", async (t) => {
    const expected = expectedIndexDescriptions(User);
    const actual = asActualIndexes(User);
    const cases = [
        ["missing index", []],
        ["wrong keys", [{ ...actual[0], key: { email: -1 } }]],
        ["missing unique option", [{ ...actual[0], unique: false }]],
        ["unexpected TTL index", [...actual, { name: "unexpected_ttl", key: { createdAt: 1 }, expireAfterSeconds: 60 }]]
    ];

    for (const [label, indexes] of cases) {
        await t.test(label, async () => {
            const model = {
                modelName: "Fixture",
                schema: { indexes: () => expected },
                collection: { indexes: async () => indexes }
            };
            assert.ok((await checkRequiredIndexReadiness({ models: [model], connectionReadyState: 1 })).length > 0);
            assert.equal(areRequiredIndexesReady(), false);
        });
    }

    await t.test("index-list error", async () => {
        const model = {
            modelName: "Unavailable",
            schema: { indexes: () => expected },
            collection: { indexes: async () => { throw new Error("private server detail"); } }
        };
        const issues = await checkRequiredIndexReadiness({ models: [model], connectionReadyState: 1 });
        assert.deepEqual(issues, ["Unavailable indexes could not be verified."]);
        assert.equal(areRequiredIndexesReady(), false);
    });
});

test("required index readiness rejects disconnected or malformed model input", async () => {
    assert.ok((await checkRequiredIndexReadiness({ models: [User], connectionReadyState: 0 })).length > 0);
    assert.equal(areRequiredIndexesReady(), false);
    assert.ok((await checkRequiredIndexReadiness({ models: [], connectionReadyState: 1 })).length > 0);
    assert.equal(areRequiredIndexesReady(), false);
    assert.equal(mongoose.connection.readyState, 0);
});
