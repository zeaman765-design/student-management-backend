const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const File = require("../models/File");
const { getFileStorageConfig } = require("./fileStorageConfig");

const STORAGE_KEY_PATTERN = /^[a-f0-9]{64}$/;
const CHECKSUM_PATTERN = /^[a-f0-9]{64}$/;
const ATTEMPT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VALID_STATES = new Set(["staged", "publishing", "published", "deleting"]);
const SELECT_FIELDS = "_id storageKey status size checksum publicationAttemptId publicationStartedAt";

const CATEGORIES = [
    "storage_configuration_unavailable",
    "storage_directory_missing",
    "storage_directory_unavailable",
    "database_read_failed",
    "filesystem_entries_unsafe",
    "filesystem_files_without_record",
    "malformed_records",
    "unsafe_storage_metadata",
    "duplicate_storage_key_records",
    "record_location_comparison_incomplete",
    "staged_missing_staging_file",
    "staged_file_in_published_directory",
    "staged_file_in_both_directories",
    "publishing_unresolved",
    "publishing_source_only",
    "publishing_destination_only",
    "publishing_files_in_both_directories",
    "publishing_file_in_neither_directory",
    "published_missing_published_file",
    "published_file_in_staging_directory",
    "published_file_in_both_directories",
    "deleting_unresolved",
    "deleting_source_only",
    "deleting_destination_only",
    "deleting_files_in_both_directories",
    "deleting_file_in_neither_directory",
    "file_size_mismatch",
    "file_checksum_mismatch",
    "file_content_unverifiable"
];

const makeCounts = () => Object.fromEntries(CATEGORIES.map((category) => [category, 0]));
const countFindings = (counts) => Object.values(counts).reduce((sum, count) => sum + count, 0);

const safeConfig = (config) => {
    if (!config || typeof config.root !== "string" || !path.isAbsolute(config.root)) return undefined;
    const root = path.resolve(config.root);
    const stagingDirectory = path.join(root, "staging");
    const publishedDirectory = path.join(root, "published");
    if (path.resolve(config.stagingDirectory || "") !== stagingDirectory ||
        path.resolve(config.publishedDirectory || "") !== publishedDirectory) return undefined;
    return { root, stagingDirectory, publishedDirectory };
};

const readRecords = async (FileModel) => {
    let query = FileModel.find({});
    if (query && typeof query.select === "function") query = query.select(SELECT_FIELDS);
    if (query && typeof query.lean === "function") query = query.lean();
    return await query;
};

const inspectDirectory = async (directory, filesystem) => {
    try {
        const info = await filesystem.lstat(directory);
        if (!info.isDirectory() || info.isSymbolicLink()) {
            return { available: false, missing: false, entries: new Map(), unsafe: 1 };
        }
        const actual = await filesystem.realpath(directory);
        if (path.relative(directory, actual) !== "") {
            return { available: false, missing: false, entries: new Map(), unsafe: 1 };
        }
        const dirents = await filesystem.readdir(directory, { withFileTypes: true });
        const entries = new Map();
        let unsafe = 0;
        for (const dirent of dirents) {
            if (!dirent.isFile() || dirent.isSymbolicLink()) {
                unsafe += 1;
                continue;
            }
            entries.set(dirent.name, path.join(directory, dirent.name));
        }
        return { available: true, missing: false, entries, unsafe };
    } catch (error) {
        if (error.code === "ENOENT") return { available: false, missing: true, entries: new Map(), unsafe: 0 };
        return { available: false, missing: false, entries: new Map(), unsafe: 0 };
    }
};

const validRecordShape = (record, counts) => {
    let valid = true;
    if (!record || !VALID_STATES.has(record.status) ||
        !Number.isSafeInteger(record.size) || record.size < 1 || record.size > 5 * 1024 * 1024 ||
        typeof record.checksum !== "string" || !CHECKSUM_PATTERN.test(record.checksum)) {
        counts.malformed_records += 1;
        valid = false;
    }
    if (!record || typeof record.storageKey !== "string" || !STORAGE_KEY_PATTERN.test(record.storageKey)) {
        counts.unsafe_storage_metadata += 1;
        valid = false;
    }
    if (record?.status === "publishing") {
        if (typeof record.publicationAttemptId !== "string" || !ATTEMPT_ID_PATTERN.test(record.publicationAttemptId) ||
            !(record.publicationStartedAt instanceof Date) || Number.isNaN(record.publicationStartedAt.getTime())) {
            counts.unsafe_storage_metadata += 1;
            valid = false;
        }
    } else if (record?.publicationAttemptId !== undefined || record?.publicationStartedAt !== undefined) {
        counts.unsafe_storage_metadata += 1;
        valid = false;
    }
    return valid;
};

const hashFileSafely = async ({ filepath, expectedSize, expectedChecksum, filesystem, platform }) => {
    if (platform === "win32" || typeof filesystem.constants?.O_NOFOLLOW !== "number") {
        return { verifiable: false };
    }
    let handle;
    try {
        handle = await filesystem.open(filepath, filesystem.constants.O_RDONLY | filesystem.constants.O_NOFOLLOW);
        const info = await handle.stat();
        if (!info.isFile()) return { verifiable: false };
        if (info.size !== expectedSize) return { verifiable: true, sizeMismatch: true };
        if (info.size > 5 * 1024 * 1024) return { verifiable: false };
        const bytes = await handle.readFile();
        return {
            verifiable: true,
            sizeMismatch: bytes.length !== expectedSize,
            checksumMismatch: bytes.length === expectedSize &&
                crypto.createHash("sha256").update(bytes).digest("hex") !== expectedChecksum
        };
    } catch (_) {
        return { verifiable: false };
    } finally {
        if (handle) {
            try { await handle.close(); } catch (_) { /* report remains conservative */ }
        }
    }
};

const createFileReconciliationService = ({
    FileModel = File,
    storageConfigProvider = getFileStorageConfig,
    filesystem = fs,
    platform = process.platform
} = {}) => {
    const generateReport = async () => {
        const counts = makeCounts();
        let complete = true;
        let config;
        try { config = safeConfig(storageConfigProvider()); }
        catch (_) { config = undefined; }
        if (!config) {
            counts.storage_configuration_unavailable = 1;
            return { complete: false, clean: false, counts };
        }

        let records;
        let databaseAvailable = true;
        try {
            records = await readRecords(FileModel);
            if (!Array.isArray(records)) throw new Error("malformed result");
        } catch (_) {
            databaseAvailable = false;
            complete = false;
            counts.database_read_failed = 1;
            records = [];
        }

        const [staging, published] = await Promise.all([
            inspectDirectory(config.stagingDirectory, filesystem),
            inspectDirectory(config.publishedDirectory, filesystem)
        ]);
        for (const directory of [staging, published]) {
            if (directory.missing) {
                counts.storage_directory_missing += 1;
                complete = false;
            } else if (!directory.available) {
                counts.storage_directory_unavailable += 1;
                complete = false;
            }
            counts.filesystem_entries_unsafe += directory.unsafe;
            if (directory.unsafe) complete = false;
        }

        const keyGroups = new Map();
        const checkedRecords = [];
        for (const record of records) {
            const valid = validRecordShape(record, counts);
            if (!valid) complete = false;
            if (record && typeof record.storageKey === "string" && STORAGE_KEY_PATTERN.test(record.storageKey)) {
                const group = keyGroups.get(record.storageKey) || [];
                group.push(record);
                keyGroups.set(record.storageKey, group);
            }
            checkedRecords.push({ record, valid });
        }

        const duplicateKeys = new Set();
        for (const group of keyGroups.values()) {
            if (group.length > 1) {
                counts.duplicate_storage_key_records += group.length;
                duplicateKeys.add(group[0].storageKey);
                complete = false;
            }
        }

        const matchedKeys = new Set(keyGroups.keys());
        if (databaseAvailable) {
            for (const entries of [staging.entries, published.entries]) {
                for (const key of entries.keys()) {
                    if (!matchedKeys.has(key)) counts.filesystem_files_without_record += 1;
                }
            }
        }

        for (const { record, valid } of checkedRecords) {
            if (!record || !STORAGE_KEY_PATTERN.test(record.storageKey || "") || duplicateKeys.has(record.storageKey)) continue;
            if (!staging.available || !published.available) {
                counts.record_location_comparison_incomplete += 1;
                complete = false;
                continue;
            }

            const sourcePath = staging.entries.get(record.storageKey);
            const destinationPath = published.entries.get(record.storageKey);
            const sourceExists = Boolean(sourcePath);
            const destinationExists = Boolean(destinationPath);
            const status = record.status;

            if (status === "staged") {
                if (!sourceExists && !destinationExists) counts.staged_missing_staging_file += 1;
                else if (!sourceExists && destinationExists) counts.staged_file_in_published_directory += 1;
                else if (sourceExists && destinationExists) counts.staged_file_in_both_directories += 1;
            } else if (status === "publishing") {
                counts.publishing_unresolved += 1;
                if (sourceExists && !destinationExists) counts.publishing_source_only += 1;
                else if (!sourceExists && destinationExists) counts.publishing_destination_only += 1;
                else if (sourceExists && destinationExists) counts.publishing_files_in_both_directories += 1;
                else counts.publishing_file_in_neither_directory += 1;
            } else if (status === "published") {
                if (!destinationExists) counts.published_missing_published_file += 1;
                if (sourceExists && !destinationExists) counts.published_file_in_staging_directory += 1;
                if (sourceExists && destinationExists) counts.published_file_in_both_directories += 1;
            } else if (status === "deleting") {
                counts.deleting_unresolved += 1;
                if (sourceExists && !destinationExists) counts.deleting_source_only += 1;
                else if (!sourceExists && destinationExists) counts.deleting_destination_only += 1;
                else if (sourceExists && destinationExists) counts.deleting_files_in_both_directories += 1;
                else counts.deleting_file_in_neither_directory += 1;
            } else {
                continue;
            }

            if (valid) {
                const presentFiles = [
                    sourceExists && sourcePath,
                    destinationExists && destinationPath
                ].filter(Boolean);
                for (const filepath of presentFiles) {
                    const result = await hashFileSafely({
                        filepath,
                        expectedSize: record.size,
                        expectedChecksum: record.checksum,
                        filesystem,
                        platform
                    });
                    if (!result.verifiable) {
                        counts.file_content_unverifiable += 1;
                        complete = false;
                    } else {
                        if (result.sizeMismatch) counts.file_size_mismatch += 1;
                        if (result.checksumMismatch) counts.file_checksum_mismatch += 1;
                    }
                }
            }
        }

        if (!databaseAvailable) counts.filesystem_files_without_record = 0;
        const findings = countFindings(counts);
        return { complete, clean: complete && findings === 0, counts };
    };

    return { generateReport };
};

module.exports = {
    createFileReconciliationService,
    safeConfig,
    inspectDirectory,
    hashFileSafely,
    CATEGORIES
};
