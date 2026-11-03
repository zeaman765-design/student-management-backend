const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { test } = require("node:test");
const mongoose = require("mongoose");
const File = require("../models/File");
const { createAuditEvent } = require("../services/auditService");
const {
    FilePublicationError,
    assertExpectedLayout,
    verifyPrivateStorageLayout,
    createFilePublicationService
} = require("../services/filePublicationService");

const replace = (target, key, value) => {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, writable: true, value });
    return () => {
        if (descriptor) Object.defineProperty(target, key, descriptor);
        else delete target[key];
    };
};

const cloneRecord = (record) => record && ({ ...record,
    publicationStartedAt: record.publicationStartedAt && new Date(record.publicationStartedAt)
});

const matchingFilter = (record, filter) => Object.entries(filter).every(([key, expected]) => {
    const actual = record[key];
    if (expected && typeof expected === "object" && Object.hasOwn(expected, "$exists")) {
        return expected.$exists ? actual !== undefined : actual === undefined;
    }
    if (actual instanceof Date && expected instanceof Date) return actual.getTime() === expected.getTime();
    if (key === "_id") return String(actual) === String(expected);
    return actual === expected;
});

const withFixture = async (options = {}, callback) => {
    const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "astu-file-publish-"));
    const config = {
        root: temporaryRoot,
        stagingDirectory: path.join(temporaryRoot, "staging"),
        publishedDirectory: path.join(temporaryRoot, "published")
    };
    await fs.mkdir(config.stagingDirectory, { mode: 0o700 });
    await fs.mkdir(config.publishedDirectory, { mode: 0o700 });

    const fileId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const storageKey = crypto.randomBytes(32).toString("hex");
    const bytes = Buffer.from("private staged fixture bytes");
    const record = {
        _id: fileId,
        owner: options.owner || actorId,
        storageKey,
        displayFilename: "lecture.pdf",
        contentType: "application/pdf",
        size: bytes.length,
        checksum: crypto.createHash("sha256").update(bytes).digest("hex"),
        status: "staged",
        createdAt: new Date(),
        updatedAt: new Date()
    };
    const records = new Map([[String(fileId), cloneRecord(record)]]);
    const updates = [];
    const auditEvents = [];
    const logs = [];
    const priorMethods = [
        replace(File, "findById", (id) => ({ lean: async () => cloneRecord(records.get(String(id))) })),
        replace(File, "updateOne", async (filter, update, optionsForUpdate) => {
            updates.push({ filter, update, options: optionsForUpdate });
            const current = records.get(String(filter._id));
            if (!current || !matchingFilter(current, filter)) return { matchedCount: 0, modifiedCount: 0 };
            Object.assign(current, update.$set || {});
            for (const field of Object.keys(update.$unset || {})) delete current[field];
            return { matchedCount: 1, modifiedCount: 1 };
        })
    ];
    const session = { fixtureSession: true };
    let failAuditAction = options.failAuditAction;
    let ambiguousAction = options.ambiguousAction;
    const auditModel = {
        async create(documents, createOptions) {
            assert.equal(createOptions.session, session, "audit insert must use the transaction session");
            const event = documents[0];
            if (event.action === failAuditAction) throw new Error("database failure with C:\\private\\token=do-not-leak");
            auditEvents.push(event);
            return documents;
        }
    };
    const transaction = async ({ connection, mutate, auditEvent }) => {
        assert.equal(connection, File.db);
        const before = cloneRecord(records.get(String(fileId)));
        let action;
        try {
            const result = await mutate(session);
            const event = typeof auditEvent === "function" ? await auditEvent(result) : auditEvent;
            action = event.action;
            await createAuditEvent(event, { Model: auditModel, session });
            if (action === ambiguousAction) {
                throw new Error("UnknownTransactionCommitResult: private key and path must not escape");
            }
            return result;
        } catch (error) {
            if (action !== ambiguousAction) records.set(String(fileId), before);
            throw error;
        }
    };
    const service = createFilePublicationService({
        FileModel: File,
        transaction,
        storageConfigProvider: () => config,
        ensurePrivateStorage: async ({ config: value }) => assertExpectedLayout(value),
        filesystem: options.filesystem || fs,
        platform: "linux",
        uuid: options.uuid || (() => "3b241101-e2bb-4255-8caf-4136c566a962"),
        now: () => new Date("2026-10-16T10:00:00.000Z"),
        authorizeActor: options.authorizeActor || (async (context, fileRecord) => {
            if (!context || context.authorized !== true) return false;
            if (fileRecord && fileRecord.owner && String(fileRecord.owner) === String(context.userId)) {
                return true;
            }
            if (context.isPrivileged === true) {
                return true;
            }
            return false;
        }),
        logger: (message) => logs.push(message)
    });

    try {
        await fs.writeFile(path.join(config.stagingDirectory, storageKey), bytes);
        const fixture = {
            temporaryRoot, config, fileId, actorId, storageKey, bytes, record, records,
            updates, auditEvents, logs, session, service,
            serviceTransaction: transaction,
            actorContext: { userId: actorId, authorized: true },
            get failAuditAction() { return failAuditAction; },
            set failAuditAction(value) { failAuditAction = value; },
            get ambiguousAction() { return ambiguousAction; },
            set ambiguousAction(value) { ambiguousAction = value; },
            setRecord(value) { records.set(String(fileId), cloneRecord(value)); },
            async close() { priorMethods.reverse().forEach((restore) => restore()); await fs.rm(temporaryRoot, { recursive: true, force: true }); }
        };
        return await callback(fixture);
    } finally {
        priorMethods.reverse().forEach((restore) => restore());
        await fs.rm(temporaryRoot, { recursive: true, force: true });
    }
};

test("only staged records can be claimed", async () => {
    await withFixture({}, async (fixture) => {
        const result = await fixture.service.publishFile(fixture.fileId, fixture.actorContext);
        assert.deepEqual(result, { fileId: String(fixture.fileId), status: "published" });
        assert.deepEqual(fixture.updates.map(({ filter }) => filter.status), ["staged", "publishing"]);
    });

    for (const status of ["publishing", "published", "deleting"]) {
        await withFixture({}, async (fixture) => {
            const invalid = { ...fixture.record, status };
            if (status === "publishing") {
                invalid.publicationAttemptId = "3b241101-e2bb-4255-8caf-4136c566a962";
                invalid.publicationStartedAt = new Date();
            }
            fixture.setRecord(invalid);
            await assert.rejects(fixture.service.publishFile(fixture.fileId, fixture.actorContext),
                (error) => error instanceof FilePublicationError && error.statusCode === 409);
            assert.equal(fixture.updates.length, 0);
        });
    }
});

test("competing publishers cannot claim the same record", async () => {
    await withFixture({}, async (fixture) => {
        const results = await Promise.allSettled([
            fixture.service.publishFile(fixture.fileId, fixture.actorContext),
            fixture.service.publishFile(fixture.fileId, fixture.actorContext)
        ]);
        assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
        assert.equal(results.filter((result) => result.status === "rejected").length, 1);
        assert.equal(fixture.auditEvents.filter((event) => event.action === "file.publish.start").length, 1);
        assert.equal(fixture.auditEvents.filter((event) => event.action === "file.publish.complete").length, 1);
    });
});

test("an unauthorized internal actor cannot read or claim a File for publication", async () => {
    await withFixture({}, async (fixture) => {
        const service = createFilePublicationService({
            FileModel: File, transaction: fixture.serviceTransaction,
            storageConfigProvider: () => fixture.config,
            ensurePrivateStorage: async ({ config }) => assertExpectedLayout(config),
            platform: "linux", authorizeActor: async () => false, logger: () => {}
        });
        await assert.rejects(service.publishFile(fixture.fileId, fixture.actorContext),
            (error) => error.code === "AUTHORIZED_ACTOR_REQUIRED");
        assert.equal(fixture.updates.length, 0);
    });
});

test("claim metadata is generated server-side, matched at completion, and start audit is approved", async () => {
    await withFixture({}, async (fixture) => {
        await fixture.service.publishFile(fixture.fileId, fixture.actorContext);
        const [claim, completion] = fixture.updates;
        assert.deepEqual(claim.update.$set, {
            status: "publishing",
            publicationAttemptId: "3b241101-e2bb-4255-8caf-4136c566a962",
            publicationStartedAt: new Date("2026-10-16T10:00:00.000Z")
        });
        assert.equal(claim.filter.status, "staged");
        assert.equal(claim.options.session, fixture.session);
        assert.equal(completion.filter._id.toString(), fixture.fileId.toString());
        assert.equal(completion.filter.status, "publishing");
        assert.equal(completion.filter.publicationAttemptId, claim.update.$set.publicationAttemptId);
        assert.equal(completion.filter.publicationStartedAt.getTime(), claim.update.$set.publicationStartedAt.getTime());
        assert.deepEqual(completion.update.$unset, { publicationAttemptId: 1, publicationStartedAt: 1 });
        assert.equal(completion.options.session, fixture.session);
        assert.deepEqual(fixture.auditEvents.map(({ action, outcome, targetType }) => ({ action, outcome, targetType })), [
            { action: "file.publish.start", outcome: "success", targetType: "File" },
            { action: "file.publish.complete", outcome: "success", targetType: "File" }
        ]);
    });
});

test("filesystem move failures preserve the source and publishing state without reset or cleanup", async () => {
    await withFixture({ filesystem: { ...fs, rename: async () => { throw new Error("path and token should not be logged"); } } }, async (fixture) => {
        await assert.rejects(fixture.service.publishFile(fixture.fileId, fixture.actorContext),
            (error) => error.code === "FILESYSTEM_MOVE_FAILED" && !error.message.includes("token"));
        assert.equal((await fs.readFile(path.join(fixture.config.stagingDirectory, fixture.storageKey))).equals(fixture.bytes), true);
        assert.equal(fixture.records.get(String(fixture.fileId)).status, "publishing");
        assert.equal(fixture.updates.length, 1, "failure must not reset the record to staged");
        assert.equal(fixture.logs.some((message) => message.includes(fixture.storageKey)), false);
    });
});

test("publication-start audit failure leaves the upload staged and does not move it", async () => {
    await withFixture({ failAuditAction: "file.publish.start" }, async (fixture) => {
        await assert.rejects(fixture.service.publishFile(fixture.fileId, fixture.actorContext),
            (error) => error.code === "PUBLICATION_START_FAILED");
        assert.equal(fixture.records.get(String(fixture.fileId)).status, "staged");
        assert.equal(await fs.readFile(path.join(fixture.config.stagingDirectory, fixture.storageKey)).then((bytes) => bytes.equals(fixture.bytes)), true);
        assert.equal(fixture.auditEvents.length, 0);
    });
});

test("a rename with an ambiguous filesystem result retains the destination and publishing state", async () => {
    await withFixture({ filesystem: {
        ...fs,
        async rename(source, destination) {
            await fs.rename(source, destination);
            throw new Error("rename completion could not be confirmed");
        }
    } }, async (fixture) => {
        await assert.rejects(fixture.service.publishFile(fixture.fileId, fixture.actorContext),
            (error) => error.code === "FILESYSTEM_MOVE_FAILED");
        assert.equal(fixture.records.get(String(fixture.fileId)).status, "publishing");
        assert.equal(await fs.readFile(path.join(fixture.config.publishedDirectory, fixture.storageKey)).then((bytes) => bytes.equals(fixture.bytes)), true);
        await assert.rejects(fs.stat(path.join(fixture.config.stagingDirectory, fixture.storageKey)), { code: "ENOENT" });
    });
});

test("an existing published destination is never overwritten", async () => {
    await withFixture({}, async (fixture) => {
        const destination = path.join(fixture.config.publishedDirectory, fixture.storageKey);
        const existingBytes = Buffer.from("pre-existing destination");
        await fs.writeFile(destination, existingBytes);
        await assert.rejects(fixture.service.publishFile(fixture.fileId, fixture.actorContext),
            (error) => error.code === "DESTINATION_EXISTS");
        assert.equal((await fs.readFile(destination)).equals(existingBytes), true);
        assert.equal((await fs.readFile(path.join(fixture.config.stagingDirectory, fixture.storageKey))).equals(fixture.bytes), true);
        assert.equal(fixture.records.get(String(fixture.fileId)).status, "publishing");
    });
});

test("size or checksum mismatch prevents transition to published and retains the moved file", async () => {
    await withFixture({}, async (fixture) => {
        fixture.record.checksum = "0".repeat(64);
        fixture.setRecord(fixture.record);
        await assert.rejects(fixture.service.publishFile(fixture.fileId, fixture.actorContext),
            (error) => error.code === "FILE_INTEGRITY_MISMATCH");
        assert.equal(fixture.records.get(String(fixture.fileId)).status, "publishing");
        assert.equal(fixture.updates.length, 1);
        assert.equal(await fs.stat(path.join(fixture.config.publishedDirectory, fixture.storageKey)).then((stat) => stat.isFile()), true);
    });

    await withFixture({}, async (fixture) => {
        fixture.record.size += 1;
        fixture.setRecord(fixture.record);
        await assert.rejects(fixture.service.publishFile(fixture.fileId, fixture.actorContext),
            (error) => error.code === "FILE_INTEGRITY_MISMATCH");
        assert.equal(fixture.records.get(String(fixture.fileId)).status, "publishing");
    });
});

test("completion audit failure cannot report success or undo/move files blindly", async () => {
    await withFixture({ failAuditAction: "file.publish.complete" }, async (fixture) => {
        await assert.rejects(fixture.service.publishFile(fixture.fileId, fixture.actorContext),
            (error) => error.code === "PUBLICATION_COMPLETION_FAILED");
        assert.equal(fixture.records.get(String(fixture.fileId)).status, "publishing");
        assert.equal(await fs.stat(path.join(fixture.config.publishedDirectory, fixture.storageKey)).then((stat) => stat.isFile()), true);
        await assert.rejects(fs.stat(path.join(fixture.config.stagingDirectory, fixture.storageKey)), { code: "ENOENT" });
        assert.deepEqual(fixture.auditEvents.map((event) => event.action), ["file.publish.start"]);
    });
});

test("stale or mismatched attempts cannot complete another publication", async () => {
    await withFixture({}, async (fixture) => {
        const filesystem = {
            ...fs,
            async readFile(filepath) {
                const bytes = await fs.readFile(filepath);
                const current = fixture.records.get(String(fixture.fileId));
                current.publicationAttemptId = "6ba7b810-9dad-41d1-80b4-00c04fd430c8";
                return bytes;
            }
        };
        const service = createFilePublicationService({
            FileModel: File, transaction: fixture.serviceTransaction,
            storageConfigProvider: () => fixture.config,
            ensurePrivateStorage: async ({ config }) => assertExpectedLayout(config),
            filesystem, platform: "linux", uuid: () => "3b241101-e2bb-4255-8caf-4136c566a962",
            now: () => new Date("2026-10-16T10:00:00.000Z"),
            authorizeActor: async (context, fileRecord) => {
                if (!context || context.authorized !== true) return false;
                if (fileRecord && fileRecord.owner && String(fileRecord.owner) === String(context.userId)) {
                    return true;
                }
                return false;
            },
            logger: (message) => fixture.logs.push(message)
        });
        await assert.rejects(service.publishFile(fixture.fileId, fixture.actorContext),
            (error) => error.code === "PUBLICATION_ATTEMPT_MISMATCH");
        assert.equal(fixture.records.get(String(fixture.fileId)).status, "publishing");
        assert.equal(fixture.records.get(String(fixture.fileId)).publicationAttemptId, "6ba7b810-9dad-41d1-80b4-00c04fd430c8");
        assert.equal(await fs.stat(path.join(fixture.config.publishedDirectory, fixture.storageKey)).then((stat) => stat.isFile()), true);
    });
});

test("ambiguous transaction outcomes preserve files and state evidence", async () => {
    await withFixture({ ambiguousAction: "file.publish.start" }, async (fixture) => {
        await assert.rejects(fixture.service.publishFile(fixture.fileId, fixture.actorContext),
            (error) => error.code === "PUBLICATION_START_FAILED" && !error.message.includes("private key"));
        assert.equal(fixture.records.get(String(fixture.fileId)).status, "publishing");
        assert.equal(await fs.readFile(path.join(fixture.config.stagingDirectory, fixture.storageKey)).then((b) => b.equals(fixture.bytes)), true);
    });

    await withFixture({ ambiguousAction: "file.publish.complete" }, async (fixture) => {
        await assert.rejects(fixture.service.publishFile(fixture.fileId, fixture.actorContext),
            (error) => error.code === "PUBLICATION_COMPLETION_FAILED" && !error.message.includes("path"));
        assert.equal(fixture.records.get(String(fixture.fileId)).status, "published");
        assert.equal(await fs.stat(path.join(fixture.config.publishedDirectory, fixture.storageKey)).then((stat) => stat.isFile()), true);
    });
});

test("audit events and safe errors omit paths, keys, names, attempts, and raw database errors", async () => {
    await withFixture({ failAuditAction: "file.publish.complete" }, async (fixture) => {
        let thrown;
        try { await fixture.service.publishFile(fixture.fileId, fixture.actorContext); }
        catch (error) { thrown = error; }
        assert.ok(thrown instanceof FilePublicationError);
        const serializedEvents = JSON.stringify(fixture.auditEvents);
        const serializedError = JSON.stringify({ message: thrown.message, code: thrown.code });
        for (const value of [fixture.config.root, fixture.storageKey, "lecture.pdf", "3b241101-e2bb-4255-8caf-4136c566a962", "database failure"]) {
            assert.equal(serializedEvents.includes(value), false);
            assert.equal(serializedError.includes(value), false);
        }
        assert.ok(fixture.logs.every((message) => !message.includes(fixture.config.root) && !message.includes(fixture.storageKey)));
    });
});

test("storage layout verification fails closed for unverified Windows ACLs and rejects unsafe POSIX directories", async () => {
    const config = { root: "C:\\safe", stagingDirectory: "C:\\safe\\staging", publishedDirectory: "C:\\safe\\published" };
    await assert.rejects(verifyPrivateStorageLayout({ config, platform: "win32" }),
        (error) => error.code === "STORAGE_PERMISSIONS_UNVERIFIED");
    assert.throws(() => assertExpectedLayout({ ...config, publishedDirectory: "C:\\other" }),
        (error) => error.code === "STORAGE_UNAVAILABLE");

    const paths = ["/private", "/private/staging", "/private/published"];
    const unsafeFilesystem = {
        async mkdir() {},
        async lstat(directory) {
            return { mode: 0o40755, dev: 1, isDirectory: () => true, isSymbolicLink: () => false };
        },
        async realpath(directory) { return directory; }
    };
    assert.equal(paths.length, 3);
    await assert.rejects(verifyPrivateStorageLayout({
        config: { root: paths[0], stagingDirectory: paths[1], publishedDirectory: paths[2] },
        filesystem: unsafeFilesystem,
        platform: "linux"
    }), (error) => error.code === "STORAGE_UNAVAILABLE");

    const privateFilesystem = {
        async mkdir() {},
        async lstat() {
            return { mode: 0o40700, dev: 7, isDirectory: () => true, isSymbolicLink: () => false };
        },
        async realpath(directory) { return directory; }
    };
    const privateLayout = await verifyPrivateStorageLayout({
        config: { root: paths[0], stagingDirectory: paths[1], publishedDirectory: paths[2] },
        filesystem: privateFilesystem,
        platform: "linux"
    });
    assert.equal(privateLayout.deviceId, 7);
});

test("file owner can publish when authorized", async () => {
    await withFixture({}, async (fixture) => {
        assert.equal(String(fixture.record.owner), String(fixture.actorContext.userId));
        const result = await fixture.service.publishFile(fixture.fileId, fixture.actorContext);
        assert.deepEqual(result, { fileId: String(fixture.fileId), status: "published" });
        assert.equal(fixture.records.get(String(fixture.fileId)).status, "published");
        assert.deepEqual(fixture.auditEvents.map((e) => e.action), [
            "file.publish.start",
            "file.publish.complete"
        ]);
    });
});

test("a different user cannot publish another user's file", async () => {
    await withFixture({}, async (fixture) => {
        const differentUserContext = {
            userId: new mongoose.Types.ObjectId(),
            authorized: true
        };
        assert.notEqual(String(fixture.record.owner), String(differentUserContext.userId));
        await assert.rejects(
            fixture.service.publishFile(fixture.fileId, differentUserContext),
            (error) => {
                assert.ok(error instanceof FilePublicationError);
                assert.equal(error.code, "AUTHORIZED_ACTOR_REQUIRED");
                assert.equal(error.statusCode, 403);
                return true;
            }
        );
        assert.equal(fixture.updates.length, 0);
        assert.equal(fixture.auditEvents.length, 0);
        assert.equal(fixture.records.get(String(fixture.fileId)).status, "staged");
    });
});

test("a privileged administrative actor can publish a file across owners", async () => {
    await withFixture({}, async (fixture) => {
        const privilegedAdminContext = {
            userId: new mongoose.Types.ObjectId(),
            authorized: true,
            isPrivileged: true
        };
        assert.notEqual(String(fixture.record.owner), String(privilegedAdminContext.userId));
        const result = await fixture.service.publishFile(fixture.fileId, privilegedAdminContext);
        assert.deepEqual(result, { fileId: String(fixture.fileId), status: "published" });
        assert.equal(fixture.records.get(String(fixture.fileId)).status, "published");
        assert.deepEqual(fixture.auditEvents.map((e) => String(e.actor)), [
            String(privilegedAdminContext.userId),
            String(privilegedAdminContext.userId)
        ]);
    });
});

test("missing, invalid, or malformed file records are handled safely without information leaks", async () => {
    await withFixture({}, async (fixture) => {
        const nonExistentId = new mongoose.Types.ObjectId();
        await assert.rejects(
            fixture.service.publishFile(nonExistentId, fixture.actorContext),
            (error) => {
                assert.ok(error instanceof FilePublicationError);
                assert.equal(error.code, "FILE_NOT_FOUND");
                assert.equal(error.statusCode, 404);
                return true;
            }
        );

        await assert.rejects(
            fixture.service.publishFile("invalid-id-format", fixture.actorContext),
            (error) => {
                assert.ok(error instanceof FilePublicationError);
                assert.equal(error.code, "INVALID_FILE_ID");
                assert.equal(error.statusCode, 400);
                return true;
            }
        );

        await assert.rejects(
            fixture.service.publishFile(fixture.fileId, null),
            (error) => error.code === "AUTHORIZED_ACTOR_REQUIRED" && error.statusCode === 403
        );
        await assert.rejects(
            fixture.service.publishFile(fixture.fileId, { userId: "invalid-user-id" }),
            (error) => error.code === "AUTHORIZED_ACTOR_REQUIRED" && error.statusCode === 403
        );

        // Cross-user attacker cannot discover that victim's file is not staged (prevents oracle)
        fixture.setRecord({ ...fixture.record, status: "published" });
        const unauthorizedActor = {
            userId: new mongoose.Types.ObjectId(),
            authorized: true
        };
        await assert.rejects(
            fixture.service.publishFile(fixture.fileId, unauthorizedActor),
            (error) => {
                assert.equal(error.code, "AUTHORIZED_ACTOR_REQUIRED");
                assert.equal(error.statusCode, 403);
                return true;
            }
        );

        // Legitimate owner sees 409 FILE_NOT_STAGED for non-staged file
        await assert.rejects(
            fixture.service.publishFile(fixture.fileId, fixture.actorContext),
            (error) => {
                assert.equal(error.code, "FILE_NOT_STAGED");
                assert.equal(error.statusCode, 409);
                return true;
            }
        );

        // Unexpected error in authorizeActor returns 503 AUTHORIZATION_UNAVAILABLE
        const failingAuthService = createFilePublicationService({
            FileModel: File,
            transaction: fixture.serviceTransaction,
            storageConfigProvider: () => fixture.config,
            ensurePrivateStorage: async ({ config }) => assertExpectedLayout(config),
            platform: "linux",
            authorizeActor: async () => { throw new Error("Database connection dropped"); },
            logger: () => {}
        });
        await assert.rejects(
            failingAuthService.publishFile(fixture.fileId, fixture.actorContext),
            (error) => {
                assert.equal(error.code, "AUTHORIZATION_UNAVAILABLE");
                assert.equal(error.statusCode, 503);
                return true;
            }
        );
    });
});
