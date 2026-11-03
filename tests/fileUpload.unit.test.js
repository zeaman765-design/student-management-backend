const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const mongoose = require("mongoose");
const {
    preparePrivateStaging,
    prepareStagingDirectories,
    assertSafeExistingPath,
    isUploadDeploymentEnabled,
    receiveSingleUpload
} = require("../middleware/uploadMiddleware");
const { fileUploadLimiter } = require("../middleware/ratelimiterMiddlware");
const protect = require("../middleware/authMiddleware");
const { requirePermission } = require("../middleware/permissionMiddleware");
const userRouter = require("../routes/userRoute");
const { createUploadController } = require("../controllers/fileController");
const File = require("../models/File");
const { inspectStagedFile, sanitizeDisplayFilename } = require("../services/fileUploadValidation");
const {
    runAuditedTransaction,
    TRANSACTION_OUTCOMES
} = require("../services/auditedTransaction");

const makeResponse = () => ({
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
});

const withTempDirectory = async (callback) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "astu-upload-test-"));
    try { return await callback(directory); }
    finally { await fs.rm(directory, { recursive: true, force: true }); }
};

const makeTransactionHarness = ({ auditError, commitError, endError } = {}) => {
    const session = {
        startTransaction() { },
        async abortTransaction() { },
        async commitTransaction() { if (commitError) throw commitError; },
        async endSession() { if (endError) throw endError; }
    };
    const connection = { startSession: async () => session };
    const recordId = new mongoose.Types.ObjectId();
    const auditEvents = [];
    const FileModel = {
        db: connection,
        async create(documents, options) {
            assert.equal(options.session, session);
            return [{ ...documents[0], _id: recordId }];
        }
    };
    const auditModel = {
        db: connection,
        async create(documents, options) {
            assert.equal(options.session, session);
            if (auditError) throw auditError;
            auditEvents.push(documents[0]);
            return documents;
        }
    };
    return {
        FileModel,
        recordId,
        auditEvents,
        transaction: (options) => runAuditedTransaction({ ...options, connection, auditModel })
    };
};

test("missing storage configuration makes the upload staging guard unavailable", async () => {
    const previous = process.env.ASTU_FILE_STORAGE_ROOT;
    const previousEnabled = process.env.ASTU_FILE_UPLOADS_ENABLED;
    delete process.env.ASTU_FILE_STORAGE_ROOT;
    process.env.ASTU_FILE_UPLOADS_ENABLED = "true";
    const res = makeResponse();
    let nextCalled = false;
    try {
        await preparePrivateStaging({}, res, () => { nextCalled = true; });
    } finally {
        if (previous === undefined) delete process.env.ASTU_FILE_STORAGE_ROOT;
        else process.env.ASTU_FILE_STORAGE_ROOT = previous;
        if (previousEnabled === undefined) delete process.env.ASTU_FILE_UPLOADS_ENABLED;
        else process.env.ASTU_FILE_UPLOADS_ENABLED = previousEnabled;
    }
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, { message: "File uploads are unavailable" });
    assert.equal(nextCalled, false);
});

test("an unsafe configured storage root also keeps uploads unavailable", async () => {
    const previous = process.env.ASTU_FILE_STORAGE_ROOT;
    const previousEnabled = process.env.ASTU_FILE_UPLOADS_ENABLED;
    process.env.ASTU_FILE_STORAGE_ROOT = path.join(process.cwd(), "unsafe-storage-root");
    process.env.ASTU_FILE_UPLOADS_ENABLED = "true";
    const res = makeResponse();
    let nextCalled = false;
    try {
        await preparePrivateStaging({}, res, () => { nextCalled = true; });
    } finally {
        if (previous === undefined) delete process.env.ASTU_FILE_STORAGE_ROOT;
        else process.env.ASTU_FILE_STORAGE_ROOT = previous;
        if (previousEnabled === undefined) delete process.env.ASTU_FILE_UPLOADS_ENABLED;
        else process.env.ASTU_FILE_UPLOADS_ENABLED = previousEnabled;
    }
    assert.equal(res.statusCode, 503);
    assert.equal(nextCalled, false);
});

test("private staging directories are prepared under a temporary root", async () => {
    await withTempDirectory(async (directory) => {
        const root = path.join(directory, "private-root");
        await prepareStagingDirectories({ root, stagingDirectory: path.join(root, "staging") });
        assert.equal((await fs.lstat(root)).isDirectory(), true);
        assert.equal((await fs.lstat(path.join(root, "staging"))).isDirectory(), true);
    });
});

test("uploads default to unavailable and reject before storage or filesystem access", async () => {
    assert.equal(isUploadDeploymentEnabled(undefined, "linux"), false);
    for (const setting of [undefined, "false", "TRUE", " true"]) {
        assert.equal(isUploadDeploymentEnabled(setting, "linux"), false);
    }
    const previous = process.env.ASTU_FILE_UPLOADS_ENABLED;
    delete process.env.ASTU_FILE_UPLOADS_ENABLED;
    const res = makeResponse();
    let nextCalled = false;
    try { await preparePrivateStaging({}, res, () => { nextCalled = true; }); }
    finally {
        if (previous === undefined) delete process.env.ASTU_FILE_UPLOADS_ENABLED;
        else process.env.ASTU_FILE_UPLOADS_ENABLED = previous;
    }
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, { message: "File uploads are unavailable" });
    assert.equal(nextCalled, false);
});

test("Windows uploads remain unavailable even with the explicit enablement flag", async () => {
    assert.equal(isUploadDeploymentEnabled("true", "win32"), false);
    const previous = process.env.ASTU_FILE_UPLOADS_ENABLED;
    const previousRoot = process.env.ASTU_FILE_STORAGE_ROOT;
    process.env.ASTU_FILE_UPLOADS_ENABLED = "true";
    // If this suite runs on a non-Windows host, the production middleware still
    // cannot reach directory preparation because this configured root is invalid.
    process.env.ASTU_FILE_STORAGE_ROOT = process.cwd();
    const res = makeResponse();
    let nextCalled = false;
    try { await preparePrivateStaging({}, res, () => { nextCalled = true; }); }
    finally {
        if (previous === undefined) delete process.env.ASTU_FILE_UPLOADS_ENABLED;
        else process.env.ASTU_FILE_UPLOADS_ENABLED = previous;
        if (previousRoot === undefined) delete process.env.ASTU_FILE_STORAGE_ROOT;
        else process.env.ASTU_FILE_STORAGE_ROOT = previousRoot;
    }
    assert.equal(res.statusCode, 503);
    assert.equal(nextCalled, false);
});

test("production middleware exposes no platform or enablement override", () => {
    assert.equal(preparePrivateStaging.length, 3);
    assert.equal(require("../middleware/uploadMiddleware").createPreparePrivateStaging, undefined);
    assert.equal(isUploadDeploymentEnabled("true", "win32"), false);
});

test("existing symlink or reparse point is rejected before directory creation", async () => {
    const calls = [];
    const fakeFs = {
        async lstat(target) {
            calls.push(["lstat", target]);
            return {
                isSymbolicLink: () => true,
                isDirectory: () => true,
                attributes: 0x400
            };
        },
        async mkdir(target) { calls.push(["mkdir", target]); },
        async chmod() { calls.push(["chmod"]); },
        async realpath(target) { return target; }
    };
    const root = path.resolve(path.join(path.parse(process.cwd()).root, "astu-path-test-root"));
    await assert.rejects(prepareStagingDirectories({ root, stagingDirectory: path.join(root, "staging") }, fakeFs));
    assert.equal(calls.some(([operation]) => operation === "mkdir"), false);
});

test("staging paths are revalidated after directory creation", async () => {
    const calls = [];
    const root = path.resolve(path.join(path.parse(process.cwd()).root, "astu-revalidation-test-root"));
    let rootLstatCount = 0;
    const fakeFs = {
        async lstat(target) {
            calls.push(["lstat", target]);
            if (target === root) rootLstatCount += 1;
            return {
                isSymbolicLink: () => false,
                isDirectory: () => true,
                attributes: target === root && rootLstatCount >= 3 ? 0x400 : 0
            };
        },
        async realpath(target) { return target; },
        async mkdir(target) { calls.push(["mkdir", target]); },
        async chmod(target) { calls.push(["chmod", target]); }
    };
    await assert.rejects(prepareStagingDirectories({ root, stagingDirectory: path.join(root, "staging") }, fakeFs));
    assert.equal(calls.filter(([operation]) => operation === "mkdir").length, 2);
    assert.equal(calls.some(([operation]) => operation === "chmod"), false);
});

test("upload route requires authentication and permission before staging or Multer can write", () => {
    const uploadRoute = userRouter.stack.find((layer) => layer.route?.path === "/upload")?.route;
    assert.ok(uploadRoute);
    const handlers = uploadRoute.stack.map((layer) => layer.handle);
    assert.equal(handlers[0], protect);
    assert.equal(handlers[1].permissionKey, "files:upload:manage");
    assert.equal(handlers[2], fileUploadLimiter);
    assert.equal(handlers[3].name, preparePrivateStaging.name);
    assert.equal(handlers[4].name, receiveSingleUpload.name);
});

test("controller stores an opaque key and returns only safe public File fields", async () => {
    const owner = new mongoose.Types.ObjectId();
    const fileId = new mongoose.Types.ObjectId();
    const session = { marker: "test-session" };
    let persisted;
    let auditEvent;
    const FileModel = {
        db: {},
        async create(documents, options) {
            persisted = { ...documents[0], _id: fileId, session: options.session };
            return [persisted];
        }
    };
    const controller = createUploadController({
        FileModel,
        transaction: async (options) => {
            const record = await options.mutate(session);
            auditEvent = options.auditEvent(record);
            assert.equal(options.connection, FileModel.db);
            return record;
        },
        inspectFile: async () => ({ contentType: "image/png", size: 8, checksum: "b".repeat(64) }),
        cleanupFile: async () => { throw new Error("cleanup should not run"); },
        logger: () => { throw new Error("logger should not run"); }
    });
    const req = {
        user: { _id: owner },
        fileStorageKey: "c".repeat(64),
        fileStorageConfig: { stagingDirectory: "private-staging" },
        file: { path: "private-staging\\opaque-key", originalname: "..\\lecture.png", mimetype: "image/png" }
    };
    const res = makeResponse();
    await controller(req, res);

    assert.equal(res.statusCode, 201);
    assert.deepEqual(Object.keys(res.body.file).sort(), ["_id", "contentType", "displayFilename", "size", "status"]);
    assert.equal(res.body.file.displayFilename, "lecture.png");
    assert.equal(res.body.file.status, "staged");
    assert.match(persisted.storageKey, /^[a-f0-9]{64}$/);
    assert.equal(persisted.session, session);
    assert.deepEqual(auditEvent, {
        actor: owner, action: "file.upload", targetType: "File", targetId: fileId, outcome: "success"
    });
    assert.equal(req.auditRecorded, true);
    assert.equal(JSON.stringify(res.body).includes("storageKey"), false);
    assert.equal(JSON.stringify(res.body).includes("private-staging"), false);
    assert.equal(JSON.stringify(res.body).includes("path"), false);
});

test("content validation uses file signatures and rejects a client MIME mismatch", async () => {
    await withTempDirectory(async (directory) => {
        const pngPath = path.join(directory, "content.bin");
        await fs.writeFile(pngPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
        const verified = await inspectStagedFile(pngPath, "image/png");
        assert.equal(verified.contentType, "image/png");
        assert.equal(verified.size, 8);
        assert.match(verified.checksum, /^[a-f0-9]{64}$/);
        await assert.rejects(inspectStagedFile(pngPath, "application/pdf"), { statusCode: 415 });

        const spoofedPath = path.join(directory, "spoofed.pdf");
        await fs.writeFile(spoofedPath, "not a PDF, despite the filename and MIME type");
        await assert.rejects(inspectStagedFile(spoofedPath, "application/pdf"), { statusCode: 415 });
    });
});

test("transaction or audit failure triggers staging cleanup and sends no success response", async () => {
    const auditFailure = new Error("audit insert rejected");
    const harness = makeTransactionHarness({ auditError: auditFailure });
    let cleanupCalls = 0;
    const controller = createUploadController({
        FileModel: harness.FileModel,
        transaction: harness.transaction,
        inspectFile: async () => ({ contentType: "application/pdf", size: 5, checksum: "d".repeat(64) }),
        cleanupFile: async () => { cleanupCalls += 1; },
        logger: () => { }
    });
    const res = makeResponse();
    await controller({
        user: { _id: new mongoose.Types.ObjectId() },
        fileStorageKey: "e".repeat(64),
        fileStorageConfig: { stagingDirectory: "private" },
        file: { path: "private\\opaque", originalname: "notes.pdf", mimetype: "application/pdf" }
    }, res);

    assert.equal(cleanupCalls, 1);
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, { message: "File upload could not be completed" });
});

test("a known pre-commit audit failure safely cleans the staged file", async () => {
    await withTempDirectory(async (directory) => {
        const stagedPath = path.join(directory, "staged-content");
        await fs.writeFile(stagedPath, "temporary upload");
        const auditError = new Error("audit insert failed");
        const harness = makeTransactionHarness({ auditError });
        let cleanupCalls = 0;
        const controller = createUploadController({
            FileModel: harness.FileModel,
            transaction: harness.transaction,
            inspectFile: async () => ({ contentType: "application/pdf", size: 5, checksum: "d".repeat(64) }),
            cleanupFile: async () => { cleanupCalls += 1; await fs.unlink(stagedPath); },
            logger: () => { }
        });
        const res = makeResponse();
        await controller({
            user: { _id: new mongoose.Types.ObjectId() },
            fileStorageKey: "a".repeat(64),
            fileStorageConfig: { stagingDirectory: directory },
            file: { path: stagedPath, originalname: "notes.pdf", mimetype: "application/pdf" }
        }, res);

        assert.equal(cleanupCalls, 1);
        assert.equal(res.statusCode, 503);
        await assert.rejects(fs.stat(stagedPath), { code: "ENOENT" });
        assert.equal(harness.auditEvents.length, 0);
    });
});

test("an uncertain commit outcome preserves the staged file and returns a generic error", async () => {
    await withTempDirectory(async (directory) => {
        const stagedPath = path.join(directory, "staged-content");
        await fs.writeFile(stagedPath, "temporary upload");
        const harness = makeTransactionHarness({ commitError: new Error("ambiguous database outcome") });
        let cleanupCalls = 0;
        const controller = createUploadController({
            FileModel: harness.FileModel,
            transaction: harness.transaction,
            inspectFile: async () => ({ contentType: "application/pdf", size: 5, checksum: "d".repeat(64) }),
            cleanupFile: async () => { cleanupCalls += 1; await fs.unlink(stagedPath); },
            logger: () => { }
        });
        const res = makeResponse();
        await controller({
            user: { _id: new mongoose.Types.ObjectId() },
            fileStorageKey: "b".repeat(64),
            fileStorageConfig: { stagingDirectory: directory },
            file: { path: stagedPath, originalname: "notes.pdf", mimetype: "application/pdf" }
        }, res);

        assert.equal(cleanupCalls, 0);
        assert.equal(res.statusCode, 503);
        assert.deepEqual(res.body, { message: "File upload outcome could not be confirmed. Check its status before retrying." });
        assert.equal((await fs.readFile(stagedPath, "utf8")), "temporary upload");
    });
});

test("confirmed commit preserves the staged file", async () => {
    await withTempDirectory(async (directory) => {
        const stagedPath = path.join(directory, "staged-content");
        await fs.writeFile(stagedPath, "temporary upload");
        const harness = makeTransactionHarness();
        let cleanupCalls = 0;
        const controller = createUploadController({
            FileModel: harness.FileModel,
            transaction: harness.transaction,
            inspectFile: async () => ({ contentType: "application/pdf", size: 5, checksum: "d".repeat(64) }),
            cleanupFile: async () => { cleanupCalls += 1; await fs.unlink(stagedPath); },
            logger: () => { }
        });
        const res = makeResponse();
        await controller({
            user: { _id: new mongoose.Types.ObjectId() },
            fileStorageKey: "c".repeat(64),
            fileStorageConfig: { stagingDirectory: directory },
            file: { path: stagedPath, originalname: "notes.pdf", mimetype: "application/pdf" }
        }, res);

        assert.equal(cleanupCalls, 0);
        assert.equal(res.statusCode, 201);
        assert.equal((await fs.readFile(stagedPath, "utf8")), "temporary upload");
        assert.equal(harness.auditEvents.length, 1);
    });
});

test("post-commit session cleanup failure preserves the file and reports the committed result", async () => {
    await withTempDirectory(async (directory) => {
        const stagedPath = path.join(directory, "staged-content");
        await fs.writeFile(stagedPath, "temporary upload");
        const harness = makeTransactionHarness({ endError: new Error("session close failed") });
        let cleanupCalls = 0;
        const controller = createUploadController({
            FileModel: harness.FileModel,
            transaction: harness.transaction,
            inspectFile: async () => ({ contentType: "application/pdf", size: 5, checksum: "d".repeat(64) }),
            cleanupFile: async () => { cleanupCalls += 1; await fs.unlink(stagedPath); },
            logger: () => { }
        });
        const res = makeResponse();
        await controller({
            user: { _id: new mongoose.Types.ObjectId() },
            fileStorageKey: "d".repeat(64),
            fileStorageConfig: { stagingDirectory: directory },
            file: { path: stagedPath, originalname: "notes.pdf", mimetype: "application/pdf" }
        }, res);

        assert.equal(cleanupCalls, 0);
        assert.equal(res.statusCode, 201);
        assert.equal(res.body.file.status, "staged");
        assert.equal((await fs.readFile(stagedPath, "utf8")), "temporary upload");
        assert.equal(harness.auditEvents.length, 1);
    });
});

test("cleanup failure is observable but its path and secret details are not returned", async () => {
    const harness = makeTransactionHarness({ auditError: new Error("token=do-not-leak") });
    let logCalls = 0;
    const controller = createUploadController({
        FileModel: harness.FileModel,
        transaction: harness.transaction,
        inspectFile: async () => ({ contentType: "application/pdf", size: 5, checksum: "f".repeat(64) }),
        cleanupFile: async () => { throw new Error("C:\\private\\token=do-not-leak"); },
        logger: (...args) => { logCalls += 1; assert.equal(args.length, 0); }
    });
    const res = makeResponse();
    await controller({
        user: { _id: new mongoose.Types.ObjectId() },
        fileStorageKey: "1".repeat(64),
        fileStorageConfig: { stagingDirectory: "C:\\private" },
        file: { path: "C:\\private\\opaque", originalname: "notes.pdf", mimetype: "application/pdf" }
    }, res);

    assert.equal(logCalls, 1);
    assert.equal(res.statusCode, 503);
    assert.equal(JSON.stringify(res.body).includes("private"), false);
    assert.equal(JSON.stringify(res.body).includes("do-not-leak"), false);
});

test("staged uploads have no public download route or static serving", async () => {
    const uploadRoute = userRouter.stack.find((layer) => layer.route?.path === "/upload")?.route;
    assert.equal(uploadRoute.methods.post, true);
    assert.equal(uploadRoute.methods.get, undefined);
    assert.equal(userRouter.stack.some((layer) => String(layer.route?.path || "").includes("download")), false);
    const indexSource = await fs.readFile(path.join(__dirname, "..", "index.js"), "utf8");
    assert.doesNotMatch(indexSource, /express\.static\s*\(/);
});

test("sanitizeDisplayFilename sanitizes path traversals, Windows-reserved characters, and control codes", () => {
    // Strips path traversal / directory components
    assert.equal(sanitizeDisplayFilename("../../secret.pdf"), "secret.pdf");
    assert.equal(sanitizeDisplayFilename("..\\..\\secret.pdf"), "secret.pdf");
    assert.equal(sanitizeDisplayFilename("C:\\Users\\admin\\Desktop\\notes.pdf"), "notes.pdf");
    assert.equal(sanitizeDisplayFilename("/var/log/system.log"), "system.log");

    // Replaces Windows-reserved characters (<>:"|?*) with underscore
    assert.equal(sanitizeDisplayFilename('file<1>"2":3|4?5*6.pdf'), "file_1__2__3_4_5_6.pdf");
    assert.equal(sanitizeDisplayFilename("colon:test.pdf"), "colon_test.pdf");

    // Strips control characters
    assert.equal(sanitizeDisplayFilename("bad\u0000file\nname\r.pdf"), "badfilename.pdf");
    assert.equal(sanitizeDisplayFilename("control\u001fname\u007f.pdf"), "controlname.pdf");

    // Fallback to "upload" for empty, dot segments, or stripped strings
    assert.equal(sanitizeDisplayFilename(""), "upload");
    assert.equal(sanitizeDisplayFilename(null), "upload");
    assert.equal(sanitizeDisplayFilename(undefined), "upload");
    assert.equal(sanitizeDisplayFilename("."), "upload");
    assert.equal(sanitizeDisplayFilename(".."), "upload");
    assert.equal(sanitizeDisplayFilename("   "), "upload");
    assert.equal(sanitizeDisplayFilename("/"), "upload");
    assert.equal(sanitizeDisplayFilename("\\"), "upload");
    assert.equal(sanitizeDisplayFilename("\u0000\u0001\u0002"), "upload");

    // Preserves legitimate filenames
    assert.equal(sanitizeDisplayFilename("lecture.pdf"), "lecture.pdf");
    assert.equal(sanitizeDisplayFilename("my lecture notes (final).pdf"), "my lecture notes (final).pdf");
    assert.equal(sanitizeDisplayFilename("math-midterm_exam-v2.pdf"), "math-midterm_exam-v2.pdf");
    assert.equal(sanitizeDisplayFilename("syllabus (2026).pdf"), "syllabus (2026).pdf");

    // Trims whitespace and bounds length
    assert.equal(sanitizeDisplayFilename("   spaced.pdf   "), "spaced.pdf");
    const longName = "a".repeat(300) + ".pdf";
    assert.equal(sanitizeDisplayFilename(longName).length, 255);
});

test("filenames produced by sanitizeDisplayFilename are accepted by the File schema validator", async () => {
    const rawInputs = [
        "../../etc/passwd",
        "C:\\Windows\\System32\\calc.exe",
        'unsafe<file>:"name"|?.pdf',
        "my lecture notes (2026) - v1_final.pdf",
        "bad\u0000name\n.pdf",
        ".",
        "..",
        "",
        "a".repeat(300) + ".pdf"
    ];

    for (const raw of rawInputs) {
        const sanitized = sanitizeDisplayFilename(raw);
        const file = new File({
            owner: new mongoose.Types.ObjectId(),
            displayFilename: sanitized,
            contentType: "application/pdf",
            size: 1024,
            checksum: "a".repeat(64)
        });
        await file.validate();
        assert.equal(file.displayFilename, sanitized);
    }
});
