const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { createFileReconciliationService, safeConfig } = require("../services/fileReconciliationService");

const key = (digit) => digit.repeat(64);
const checksum = (content) => crypto.createHash("sha256").update(content).digest("hex");
const record = (storageKey, status, content = Buffer.from("file"), extra = {}) => ({
    _id: `opaque-${storageKey.slice(0, 4)}`,
    storageKey,
    status,
    size: content.length,
    checksum: checksum(content),
    ...(status === "publishing" ? {
        publicationAttemptId: "7f4d2a10-91cb-4ec2-9e13-bc4f8ec73a25",
        publicationStartedAt: new Date("2025-01-01T00:00:00.000Z")
    } : {}),
    ...extra
});

const makeModel = (records) => ({
    find(filter) {
        assert.deepEqual(filter, {});
        return {
            select(fields) {
                assert.match(fields, /storageKey/);
                return this;
            },
            lean() { return Promise.resolve(records); }
        };
    }
});

const withStorage = async (callback) => {
    const temporaryParent = await fsp.mkdtemp(path.join(os.tmpdir(), "astu-reconciliation-test-"));
    const root = path.join(temporaryParent, "private-store");
    const config = {
        root,
        stagingDirectory: path.join(root, "staging"),
        publishedDirectory: path.join(root, "published")
    };
    await fsp.mkdir(config.stagingDirectory, { recursive: true });
    await fsp.mkdir(config.publishedDirectory, { recursive: true });
    try {
        await callback({ config, root, temporaryParent });
    } finally {
        await fsp.rm(temporaryParent, { recursive: true, force: true });
    }
};

const realFilesystem = {
    lstat: (...args) => fsp.lstat(...args),
    realpath: (...args) => fsp.realpath(...args),
    readdir: (...args) => fsp.readdir(...args),
    open: (...args) => fsp.open(...args),
    constants: fsp.constants
};

const hashCapableFilesystem = {
    ...realFilesystem,
    constants: { O_RDONLY: 0, O_NOFOLLOW: 1 },
    async open(filepath) {
        return {
            stat: () => fsp.lstat(filepath),
            readFile: () => fsp.readFile(filepath),
            close: async () => {}
        };
    }
};

test("reports state/location mismatches, unknown files, malformed metadata, and unresolved attempts without sensitive output", async () => {
    await withStorage(async ({ config }) => {
        const stagedMissing = record(key("a"), "staged");
        const publishingSource = record(key("b"), "publishing");
        const publishingDestination = record(key("c"), "publishing");
        const publishingBoth = record(key("d"), "publishing");
        const publishingNeither = record(key("e"), "publishing");
        const publishedMissing = record(key("f"), "published");
        const malformed = record(key("9"), "publishing", Buffer.from("ok"), {
            publicationAttemptId: "secret-attempt-value",
            displayFilename: "private-original-name.txt"
        });

        await fsp.writeFile(path.join(config.stagingDirectory, publishingSource.storageKey), "file");
        await fsp.writeFile(path.join(config.publishedDirectory, publishingDestination.storageKey), "file");
        await fsp.writeFile(path.join(config.stagingDirectory, publishingBoth.storageKey), "file");
        await fsp.writeFile(path.join(config.publishedDirectory, publishingBoth.storageKey), "file");
        await fsp.writeFile(path.join(config.stagingDirectory, key("8")), "orphan");
        await fsp.writeFile(path.join(config.publishedDirectory, key("7")), "orphan");

        const service = createFileReconciliationService({
            FileModel: makeModel([stagedMissing, publishingSource, publishingDestination, publishingBoth,
                publishingNeither, publishedMissing, malformed]),
            storageConfigProvider: () => config,
            filesystem: realFilesystem,
            platform: "win32"
        });
        const report = await service.generateReport();

        assert.equal(report.complete, false);
        assert.equal(report.clean, false);
        assert.equal(report.counts.staged_missing_staging_file, 1);
        assert.equal(report.counts.publishing_unresolved, 5);
        assert.equal(report.counts.publishing_source_only, 1);
        assert.equal(report.counts.publishing_destination_only, 1);
        assert.equal(report.counts.publishing_files_in_both_directories, 1);
        assert.equal(report.counts.publishing_file_in_neither_directory, 2);
        assert.equal(report.counts.published_missing_published_file, 1);
        assert.equal(report.counts.filesystem_files_without_record, 2);
        assert.ok(report.counts.unsafe_storage_metadata >= 1);
        assert.ok(report.counts.file_content_unverifiable >= 1);
        const serialized = JSON.stringify(report);
        for (const secret of [config.root, key("a"), "private-original-name.txt", "secret-attempt-value"]) {
            assert.equal(serialized.includes(secret), false);
        }
    });
});

test("reports safely verifiable size and checksum mismatches", async () => {
    await withStorage(async ({ config }) => {
        const sizeMismatch = record(key("1"), "staged", Buffer.from("file"));
        const checksumMismatch = record(key("2"), "published", Buffer.from("file"), { checksum: "f".repeat(64) });
        await fsp.writeFile(path.join(config.stagingDirectory, sizeMismatch.storageKey), "larger content");
        await fsp.writeFile(path.join(config.publishedDirectory, checksumMismatch.storageKey), "file");

        const report = await createFileReconciliationService({
            FileModel: makeModel([sizeMismatch, checksumMismatch]),
            storageConfigProvider: () => config,
            filesystem: hashCapableFilesystem,
            platform: "linux"
        }).generateReport();

        assert.equal(report.counts.file_size_mismatch, 1);
        assert.equal(report.counts.file_checksum_mismatch, 1);
        assert.equal(report.clean, false);
    });
});

test("marks missing directories and failed database reads as incomplete, not clean", async () => {
    await withStorage(async ({ config }) => {
        await fsp.rm(config.stagingDirectory, { recursive: true, force: true });
        const missingDirectoryReport = await createFileReconciliationService({
            FileModel: makeModel([]), storageConfigProvider: () => config, filesystem: realFilesystem
        }).generateReport();
        assert.equal(missingDirectoryReport.complete, false);
        assert.equal(missingDirectoryReport.clean, false);
        assert.equal(missingDirectoryReport.counts.storage_directory_missing, 1);

        await fsp.mkdir(config.stagingDirectory);
        const failedModel = { find() { throw new Error("private database diagnostic"); } };
        const databaseFailureReport = await createFileReconciliationService({
            FileModel: failedModel, storageConfigProvider: () => config, filesystem: realFilesystem
        }).generateReport();
        assert.equal(databaseFailureReport.complete, false);
        assert.equal(databaseFailureReport.clean, false);
        assert.equal(databaseFailureReport.counts.database_read_failed, 1);
        assert.equal(JSON.stringify(databaseFailureReport).includes("private database diagnostic"), false);
    });
});

test("marks inaccessible directories as unavailable and does not call the scan clean", async () => {
    await withStorage(async ({ config }) => {
        const inaccessibleFilesystem = {
            ...realFilesystem,
            async readdir(directory, options) {
                if (directory === config.publishedDirectory) {
                    const error = new Error("private filesystem diagnostic");
                    error.code = "EACCES";
                    throw error;
                }
                return fsp.readdir(directory, options);
            }
        };
        const report = await createFileReconciliationService({
            FileModel: makeModel([record(key("4"), "staged")]),
            storageConfigProvider: () => config,
            filesystem: inaccessibleFilesystem,
            platform: "win32"
        }).generateReport();

        assert.equal(report.complete, false);
        assert.equal(report.clean, false);
        assert.equal(report.counts.storage_directory_unavailable, 1);
        assert.equal(report.counts.record_location_comparison_incomplete, 1);
        assert.equal(JSON.stringify(report).includes("private filesystem diagnostic"), false);
    });
});

test("rejects mismatched storage configuration without reading database or filesystem", async () => {
    const config = { root: path.resolve(os.tmpdir(), "safe-root"), stagingDirectory: "elsewhere", publishedDirectory: "elsewhere" };
    assert.equal(safeConfig(config), undefined);
    const service = createFileReconciliationService({
        FileModel: { find() { assert.fail("database must not be read when configuration is invalid"); } },
        storageConfigProvider: () => config,
        filesystem: { lstat() { assert.fail("filesystem must not be read when configuration is invalid"); } }
    });
    const report = await service.generateReport();
    assert.equal(report.complete, false);
    assert.equal(report.counts.storage_configuration_unavailable, 1);
    assert.equal(JSON.stringify(report).includes(config.root), false);
});

test("reconciliation is read-only and does not change file bytes", async () => {
    await withStorage(async ({ config }) => {
        const content = Buffer.from("unchanged contents");
        const staged = record(key("3"), "staged", content);
        const filepath = path.join(config.stagingDirectory, staged.storageKey);
        await fsp.writeFile(filepath, content);
        let writeOperations = 0;
        const observingFilesystem = {
            ...realFilesystem,
            async writeFile(...args) { writeOperations += 1; return fsp.writeFile(...args); },
            async rename(...args) { writeOperations += 1; return fsp.rename(...args); },
            async unlink(...args) { writeOperations += 1; return fsp.unlink(...args); }
        };
        await createFileReconciliationService({
            FileModel: makeModel([staged]), storageConfigProvider: () => config,
            filesystem: observingFilesystem, platform: "win32"
        }).generateReport();
        assert.equal(writeOperations, 0);
        assert.deepEqual(await fsp.readFile(filepath), content);
    });
});
