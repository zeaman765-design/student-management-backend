const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const mongoose = require("mongoose");
const File = require("../models/File");
const { runAuditedTransaction } = require("./auditedTransaction");
const { getFileStorageConfig } = require("./fileStorageConfig");

const STORAGE_KEY_PATTERN = /^[a-f0-9]{64}$/;

class FilePublicationError extends Error {
    constructor(code, statusCode, message) {
        super(message);
        this.name = "FilePublicationError";
        this.code = code;
        this.statusCode = statusCode;
    }
}

const safeLog = (logger, event) => {
    try { logger(`[file publication] ${event}`); } catch (_) { /* diagnostics cannot affect state */ }
};

const assertExpectedLayout = (config) => {
    if (!config || typeof config.root !== "string" || !path.isAbsolute(config.root)) {
        throw new FilePublicationError("STORAGE_UNAVAILABLE", 503, "File storage is unavailable");
    }
    const root = path.resolve(config.root);
    if (path.resolve(config.stagingDirectory || "") !== path.join(root, "staging") ||
        path.resolve(config.publishedDirectory || "") !== path.join(root, "published")) {
        throw new FilePublicationError("STORAGE_UNAVAILABLE", 503, "File storage is unavailable");
    }
    return { root, stagingDirectory: path.join(root, "staging"), publishedDirectory: path.join(root, "published") };
};

const verifyPrivateStorageLayout = async ({ config, filesystem = fs, platform = process.platform } = {}) => {
    const layout = assertExpectedLayout(config);
    // Node's Windows mode bits do not reveal or enforce the effective ACL.
    // Fail closed until deployment supplies a separately reviewed ACL verifier.
    if (platform === "win32") {
        throw new FilePublicationError("STORAGE_PERMISSIONS_UNVERIFIED", 503, "File storage permissions could not be verified");
    }

    try {
        const inspectPrivateDirectory = async (directory) => {
            const info = await filesystem.lstat(directory);
            if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0) {
                throw new Error("unsafe directory");
            }
            const actualPath = await filesystem.realpath(directory);
            if (path.resolve(actualPath) !== path.resolve(directory)) throw new Error("directory alias");
            return info;
        };

        // Validate the configured root and staging directory before creating
        // anything beneath them, so a symlinked root cannot redirect mkdir.
        const rootInfo = await inspectPrivateDirectory(layout.root);
        const stagingInfo = await inspectPrivateDirectory(layout.stagingDirectory);
        try { await filesystem.mkdir(layout.publishedDirectory, { mode: 0o700 }); }
        catch (error) { if (error.code !== "EEXIST") throw error; }
        const publishedInfo = await inspectPrivateDirectory(layout.publishedDirectory);
        if (rootInfo.dev !== stagingInfo.dev || rootInfo.dev !== publishedInfo.dev) {
            throw new Error("storage directories are on different volumes");
        }
        return { ...layout, deviceId: rootInfo.dev };
    } catch (error) {
        if (error instanceof FilePublicationError) throw error;
        throw new FilePublicationError("STORAGE_UNAVAILABLE", 503, "File storage is unavailable");
    }
};

const validateStagedRecord = async (FileModel, rawRecord, expectedId) => {
    if (!rawRecord || rawRecord.status !== "staged" ||
        rawRecord.publicationAttemptId !== undefined || rawRecord.publicationStartedAt !== undefined ||
        String(rawRecord._id) !== String(expectedId) ||
        typeof rawRecord.storageKey !== "string" || !STORAGE_KEY_PATTERN.test(rawRecord.storageKey)) {
        throw new FilePublicationError("FILE_NOT_STAGED", 409, "File is not available for publication");
    }
    try {
        const document = typeof FileModel.hydrate === "function"
            ? FileModel.hydrate(rawRecord)
            : new FileModel(rawRecord);
        await document.validate();
        return document;
    } catch (_) {
        throw new FilePublicationError("FILE_INVALID", 409, "File metadata is invalid");
    }
};

const readFileRecord = async (FileModel, fileId) => {
    try {
        const query = FileModel.findById(fileId);
        return query && typeof query.lean === "function" ? await query.lean() : await query;
    } catch (_) {
        throw new FilePublicationError("FILE_LOOKUP_UNAVAILABLE", 503, "File publication is unavailable");
    }
};

const findOneIfPresent = async (filesystem, filepath) => {
    try { return await filesystem.lstat(filepath); }
    catch (error) {
        if (error.code === "ENOENT") return undefined;
        throw error;
    }
};

const moveWithoutOverwrite = async ({ filesystem, source, destination, expectedDevice }) => {
    const sourceInfo = await findOneIfPresent(filesystem, source);
    if (!sourceInfo || !sourceInfo.isFile() || sourceInfo.isSymbolicLink() ||
        (expectedDevice !== undefined && sourceInfo.dev !== expectedDevice)) {
        throw new FilePublicationError("FILE_LOCATION_UNEXPECTED", 409, "File is not in the expected staging location");
    }
    if (await findOneIfPresent(filesystem, destination)) {
        throw new FilePublicationError("DESTINATION_EXISTS", 409, "File publication destination is unavailable");
    }

    // Reserve the destination with exclusive creation before rename. This
    // closes the check/rename gap: a pre-existing or racing destination makes
    // open('wx') fail instead of being overwritten. A crash may leave an empty
    // reservation, which remains visible to a future read-only reconciliation.
    let reservation;
    try {
        reservation = await filesystem.open(destination, "wx", 0o600);
    } catch (error) {
        if (error.code === "EEXIST") {
            throw new FilePublicationError("DESTINATION_EXISTS", 409, "File publication destination is unavailable");
        }
        throw error;
    }
    const reservationInfo = await reservation.stat();
    await reservation.close();
    const currentReservation = await filesystem.lstat(destination);
    if (!currentReservation.isFile() || currentReservation.isSymbolicLink() ||
        currentReservation.dev !== reservationInfo.dev || currentReservation.ino !== reservationInfo.ino) {
        throw new FilePublicationError("DESTINATION_CHANGED", 409, "File publication destination is unavailable");
    }
    await filesystem.rename(source, destination);
};

const verifyPublishedBytes = async ({ filesystem, filepath, expectedSize, expectedChecksum }) => {
    const bytes = await filesystem.readFile(filepath);
    const checksum = crypto.createHash("sha256").update(bytes).digest("hex");
    if (bytes.length !== expectedSize || checksum !== expectedChecksum) {
        throw new FilePublicationError("FILE_INTEGRITY_MISMATCH", 409, "File content did not match its metadata");
    }
};

const createFilePublicationService = ({
    FileModel = File,
    connection = FileModel.db,
    transaction = runAuditedTransaction,
    storageConfigProvider = getFileStorageConfig,
    filesystem = fs,
    ensurePrivateStorage = verifyPrivateStorageLayout,
    platform = process.platform,
    uuid = crypto.randomUUID,
    now = () => new Date(),
    authorizeActor,
    logger = console.error
} = {}) => {
    if (typeof authorizeActor !== "function") {
        throw new TypeError("A trusted actor authorization function is required");
    }
    const logCleanupPhase = (phase) => safeLog(logger, `transaction ${phase} failed`);

    const runTransaction = async (options, errorCode) => {
        try {
            return await transaction({ ...options, connection, onCleanupError: logCleanupPhase });
        } catch (error) {
            if (error.name === "SessionCleanupError") throw error;
            if (error instanceof FilePublicationError) throw error;
            safeLog(logger, `transaction ${errorCode.toLowerCase()} failed`);
            throw new FilePublicationError(errorCode, 503, "File publication could not be completed");
        }
    };

    const publishFile = async (fileId, actorContext) => {
        const actorId = actorContext && actorContext.userId;
        if (!actorContext || !mongoose.isValidObjectId(actorId)) {
            throw new FilePublicationError("AUTHORIZED_ACTOR_REQUIRED", 403, "An authorized actor is required");
        }
        if (!mongoose.isValidObjectId(fileId)) {
            throw new FilePublicationError("INVALID_FILE_ID", 400, "File identifier is invalid");
        }
        const id = new mongoose.Types.ObjectId(fileId);
        const rawRecord = await readFileRecord(FileModel, id);
        if (!rawRecord) throw new FilePublicationError("FILE_NOT_FOUND", 404, "File was not found");

        let isAuthorized;
        try {
            isAuthorized = await authorizeActor(actorContext, rawRecord);
        } catch (_) {
            throw new FilePublicationError("AUTHORIZATION_UNAVAILABLE", 503, "File publication is unavailable");
        }
        if (isAuthorized !== true) {
            throw new FilePublicationError("AUTHORIZED_ACTOR_REQUIRED", 403, "An authorized actor is required");
        }
        const record = await validateStagedRecord(FileModel, rawRecord, id);

        let layout;
        try {
            const config = storageConfigProvider();
            layout = await ensurePrivateStorage({ config, filesystem, platform });
        } catch (error) {
            safeLog(logger, "storage configuration or permissions unavailable");
            if (error instanceof FilePublicationError) throw error;
            throw new FilePublicationError("STORAGE_UNAVAILABLE", 503, "File storage is unavailable");
        }

        const attemptId = uuid();
        const startedAt = now();
        if (typeof attemptId !== "string" ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(attemptId) ||
            !(startedAt instanceof Date) || Number.isNaN(startedAt.getTime())) {
            throw new FilePublicationError("PUBLICATION_SETUP_FAILED", 503, "File publication could not be completed");
        }

        let claimApplied = false;
        const claimMutationResult = { _id: id };
        try {
            await runTransaction({
                mutate: async (session) => {
                    const result = await FileModel.updateOne({
                        _id: id,
                        status: "staged",
                        storageKey: record.storageKey,
                        checksum: record.checksum,
                        size: record.size,
                        contentType: record.contentType,
                        publicationAttemptId: { $exists: false },
                        publicationStartedAt: { $exists: false }
                    }, {
                        $set: {
                            status: "publishing",
                            publicationAttemptId: attemptId,
                            publicationStartedAt: startedAt
                        }
                    }, { session, runValidators: true });
                    if (!result || result.matchedCount !== 1) {
                        throw new FilePublicationError("FILE_NOT_STAGED", 409, "File is not available for publication");
                    }
                    claimApplied = true;
                    return claimMutationResult;
                },
                auditEvent: (claimed) => ({
                    actor: new mongoose.Types.ObjectId(actorId),
                    action: "file.publish.start",
                    targetType: "File",
                    targetId: claimed._id,
                    outcome: "success"
                })
            }, "PUBLICATION_START_FAILED");
        } catch (error) {
            if (error.name !== "SessionCleanupError" || !claimApplied) throw error;
            safeLog(logger, "session cleanup failed after publication claim commit");
        }

        const source = path.join(layout.stagingDirectory, record.storageKey);
        const destination = path.join(layout.publishedDirectory, record.storageKey);
        try {
            await moveWithoutOverwrite({ filesystem, source, destination, expectedDevice: layout.deviceId });
        } catch (error) {
            if (error instanceof FilePublicationError) throw error;
            safeLog(logger, "filesystem move failed; publication remains in progress");
            throw new FilePublicationError("FILESYSTEM_MOVE_FAILED", 503, "File publication could not be completed");
        }

        try {
            await verifyPublishedBytes({
                filesystem,
                filepath: destination,
                expectedSize: record.size,
                expectedChecksum: record.checksum
            });
        } catch (error) {
            if (error instanceof FilePublicationError) throw error;
            safeLog(logger, "published file verification failed");
            throw new FilePublicationError("FILE_VERIFICATION_FAILED", 503, "File publication could not be completed");
        }

        let completionApplied = false;
        const completedRecord = { _id: id };
        try {
            await runTransaction({
                mutate: async (session) => {
                    const result = await FileModel.updateOne({
                        _id: id,
                        status: "publishing",
                        publicationAttemptId: attemptId,
                        publicationStartedAt: startedAt
                    }, {
                        $set: { status: "published" },
                        $unset: { publicationAttemptId: 1, publicationStartedAt: 1 }
                    }, { session, runValidators: true });
                    if (!result || result.matchedCount !== 1) {
                        throw new FilePublicationError("PUBLICATION_ATTEMPT_MISMATCH", 409, "Publication attempt is no longer current");
                    }
                    completionApplied = true;
                    return completedRecord;
                },
                auditEvent: (completed) => ({
                    actor: new mongoose.Types.ObjectId(actorId),
                    action: "file.publish.complete",
                    targetType: "File",
                    targetId: completed._id,
                    outcome: "success"
                })
            }, "PUBLICATION_COMPLETION_FAILED");
        } catch (error) {
            if (error.name !== "SessionCleanupError" || !completionApplied) throw error;
            safeLog(logger, "session cleanup failed after publication completion commit");
        }

        return Object.freeze({ fileId: id.toHexString(), status: "published" });
    };

    return { publishFile };
};

module.exports = {
    FilePublicationError,
    assertExpectedLayout,
    verifyPrivateStorageLayout,
    moveWithoutOverwrite,
    verifyPublishedBytes,
    createFilePublicationService
};
