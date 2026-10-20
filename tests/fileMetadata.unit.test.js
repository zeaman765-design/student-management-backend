const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const File = require("../models/File");

const validFile = () => ({
    owner: new mongoose.Types.ObjectId(),
    displayFilename: "course-notes.pdf",
    contentType: "application/pdf",
    size: 1024,
    checksum: "a".repeat(64)
});

test("File metadata validates and defaults to staged with an opaque storage key", async () => {
    const file = new File(validFile());
    await file.validate();

    assert.equal(file.status, "staged");
    assert.match(file.storageKey, /^[a-f0-9]{64}$/);
    assert.equal(File.schema.options.timestamps, true);
    assert.equal(File.schema.path("createdAt").instance, "Date");
    assert.equal(File.schema.path("updatedAt").instance, "Date");
    assert.equal(mongoose.connection.readyState, 0);
});

test("File metadata rejects missing owner and invalid metadata", async (t) => {
    const cases = [
        ["missing owner", { ...validFile(), owner: undefined }, /owner/],
        ["path-like display filename", { ...validFile(), displayFilename: "../secret.pdf" }, /displayFilename/],
        ["control character in display filename", { ...validFile(), displayFilename: "bad\nname.pdf" }, /displayFilename/],
        ["unsupported content type", { ...validFile(), contentType: "text/html" }, /contentType/],
        ["fractional size", { ...validFile(), size: 1.5 }, /size/],
        ["oversized file", { ...validFile(), size: 5 * 1024 * 1024 + 1 }, /size/],
        ["invalid checksum", { ...validFile(), checksum: "not-a-sha256" }, /checksum/],
        ["invalid lifecycle state", { ...validFile(), status: "ready" }, /status/]
    ];

    for (const [label, fields, expectedError] of cases) {
        await t.test(label, async () => {
            await assert.rejects(new File(fields).validate(), expectedError);
        });
    }
});

test("File metadata rejects unapproved fields and declares indexes without enabling automatic creation", () => {
    assert.throws(() => new File({ ...validFile(), absolutePath: "C:\\private\\file.pdf" }), /absolutePath/);
    assert.equal(File.schema.options.strict, "throw");
    assert.equal(File.schema.options.autoIndex, false);
    assert.deepEqual(File.schema.indexes().map(([, options]) => options.name), [
        "file_storage_key_unique",
        "file_owner_created_lookup"
    ]);
});

test("File lifecycle accepts staged, publishing, published, and deleting states with state-specific metadata", async () => {
    const attemptId = "3b241101-e2bb-4255-8caf-4136c566a962";
    for (const status of ["staged", "published", "deleting"]) {
        await new File({ ...validFile(), status }).validate();
    }
    await new File({
        ...validFile(),
        status: "publishing",
        publicationAttemptId: attemptId,
        publicationStartedAt: new Date()
    }).validate();
});

test("File lifecycle rejects incomplete or state-inconsistent publication metadata", async (t) => {
    const base = validFile();
    const attempt = {
        publicationAttemptId: "3b241101-e2bb-4255-8caf-4136c566a962",
        publicationStartedAt: new Date()
    };
    const cases = [
        ["publishing without attempt ID", { ...base, status: "publishing", publicationStartedAt: new Date() }, /publicationAttemptId/],
        ["publishing without start time", { ...base, status: "publishing", publicationAttemptId: attempt.publicationAttemptId }, /publicationStartedAt/],
        ["malformed attempt ID", { ...base, status: "publishing", ...attempt, publicationAttemptId: "not-an-id" }, /publicationAttemptId/],
        ["attempt ID on staged record", { ...base, status: "staged", ...attempt }, /publicationAttemptId/],
        ["attempt metadata on published record", { ...base, status: "published", ...attempt }, /publicationAttemptId|publicationStartedAt/],
        ["attempt metadata on deleting record", { ...base, status: "deleting", ...attempt }, /publicationAttemptId|publicationStartedAt/]
    ];

    for (const [label, fields, expectedError] of cases) {
        await t.test(label, async () => {
            await assert.rejects(new File(fields).validate(), expectedError);
        });
    }
});
