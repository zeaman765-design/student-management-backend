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

test("File displayFilename schema validator rejects Windows-reserved characters, slashes, control chars, and dot segments", async (t) => {
    const invalidNames = [
        ["colon", "drive:file.pdf"],
        ["colon in middle", "lecture:final.pdf"],
        ["less-than", "notes<1>.pdf"],
        ["greater-than", "notes>1>.pdf"],
        ["double-quote", 'lecture"quote.pdf'],
        ["pipe", "lecture|pipe.pdf"],
        ["question-mark", "lecture?question.pdf"],
        ["asterisk", "lecture*wildcard.pdf"],
        ["forward-slash", "path/to/lecture.pdf"],
        ["backslash", "path\\to\\lecture.pdf"],
        ["dot segment .", "."],
        ["dot segment ..", ".."],
        ["null byte", "lecture\u0000.pdf"],
        ["control char newline", "lecture\n.pdf"],
        ["control char carriage return", "lecture\r.pdf"],
        ["control char tab", "lecture\t.pdf"],
        ["control char delete (0x7f)", "lecture\u007f.pdf"]
    ];

    for (const [label, filename] of invalidNames) {
        await t.test(label, async () => {
            await assert.rejects(
                new File({ ...validFile(), displayFilename: filename }).validate(),
                /displayFilename/
            );
        });
    }
});

test("File displayFilename schema validator accepts legitimate filenames", async (t) => {
    const validNames = [
        ["standard extension", "lecture.pdf"],
        ["multiple extensions", "archive.tar.gz"],
        ["spaces", "my lecture notes.pdf"],
        ["hyphens", "math-midterm-exam-2026.pdf"],
        ["underscores", "student_assignment_v1.pdf"],
        ["parentheses", "syllabus (fall 2026).pdf"],
        ["numbers and symbols combined", "CS101 (Lecture 3) - Notes_final.pdf"],
        ["leading dot hidden file with name", ".hidden.pdf"],
        ["image png", "photo.png"],
        ["image jpeg", "image.jpeg"],
        ["image webp", "graphic.webp"]
    ];

    for (const [label, filename] of validNames) {
        await t.test(label, async () => {
            const file = new File({ ...validFile(), displayFilename: filename });
            await file.validate();
            assert.equal(file.displayFilename, filename);
        });
    }
});
