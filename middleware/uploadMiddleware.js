const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const multer = require("multer");
const path = require("node:path");
const { getFileStorageConfig } = require("../services/fileStorageConfig");

const allowedTypes = new Set([
    "image/jpeg",
    "image/png",
    "image/webp",
    "application/pdf"
]);

const storage = multer.diskStorage({
    destination: (req, _file, callback) => callback(null, req.fileStorageConfig.stagingDirectory),
    filename: (req, _file, callback) => callback(null, req.fileStorageKey)
});

const upload = multer({
    storage,
    limits: { fileSize: 5 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, callback) => {
        if (!allowedTypes.has(file.mimetype)) {
            const error = new Error("Unsupported upload type");
            error.code = "UNSUPPORTED_UPLOAD_TYPE";
            return callback(error);
        }
        return callback(null, true);
    }
});

const removeStagedFile = async (req) => {
    if (!req.fileStorageConfig || !req.fileStorageKey) return;
    await fs.unlink(path.join(req.fileStorageConfig.stagingDirectory, req.fileStorageKey));
};

const logCleanupFailure = () => {
    // Deliberately omit the filesystem path, filename, and request data.
    console.error("[file upload] staging cleanup failed");
};

const isUploadDeploymentEnabled = (enabledSetting, platform) =>
    enabledSetting === "true" && platform !== "win32";

const isReparsePoint = (info) => info.isSymbolicLink() ||
    (typeof info.isReparsePoint === "function" && info.isReparsePoint()) ||
    (typeof info.attributes === "number" && (info.attributes & 0x400) !== 0);

const assertSafeExistingPath = async (targetPath, filesystem = fs) => {
    const absolutePath = path.resolve(targetPath);
    const parsed = path.parse(absolutePath);
    const components = absolutePath.slice(parsed.root.length).split(path.sep).filter(Boolean);
    let currentPath = parsed.root;

    for (const component of components) {
        currentPath = path.join(currentPath, component);
        let info;
        try {
            info = await filesystem.lstat(currentPath);
        } catch (error) {
            if (error.code === "ENOENT") return;
            throw error;
        }
        if (isReparsePoint(info) || !info.isDirectory()) {
            throw new Error("Unsafe storage path component");
        }

        // lstat checks each component without following its final link. These
        // checks still have a check-to-use race before Multer opens the file.
    }
};

const validateStorageConfig = (config) => {
    if (!config || typeof config.root !== "string" || typeof config.stagingDirectory !== "string" ||
        !path.isAbsolute(config.root) || !path.isAbsolute(config.stagingDirectory) ||
        path.resolve(config.root) !== config.root ||
        path.resolve(config.stagingDirectory) !== path.join(config.root, "staging")) {
        throw new Error("Invalid storage configuration");
    }
};

const prepareStagingDirectories = async (config, filesystem = fs) => {
    validateStorageConfig(config);

    // Inspect all existing ancestors before recursive mkdir can follow one.
    await assertSafeExistingPath(config.stagingDirectory, filesystem);
    await filesystem.mkdir(config.root, { recursive: true, mode: 0o700 });
    await assertSafeExistingPath(config.stagingDirectory, filesystem);
    await filesystem.mkdir(config.stagingDirectory, { recursive: true, mode: 0o700 });

    // Revalidate after creation and immediately before handing the directory
    // to Multer. This narrows, but cannot eliminate, filesystem TOCTOU races.
    await assertSafeExistingPath(config.stagingDirectory, filesystem);
    await filesystem.chmod(config.root, 0o700);
    await filesystem.chmod(config.stagingDirectory, 0o700);
    await assertSafeExistingPath(config.stagingDirectory, filesystem);
};

const preparePrivateStaging = async function preparePrivateStaging(req, res, next) {
    try {
        // This is a separate deployment opt-in; a configured storage root alone
        // is not evidence that its permissions are private. Windows stays off
        // until an effective ACL verifier is implemented and reviewed.
        if (!isUploadDeploymentEnabled(process.env.ASTU_FILE_UPLOADS_ENABLED, process.platform)) {
            return res.status(503).json({ message: "File uploads are unavailable" });
        }

        const config = getFileStorageConfig();
        await prepareStagingDirectories(config);
        req.fileStorageConfig = config;
        req.fileStorageKey = crypto.randomBytes(32).toString("hex");
        return next();
    } catch (_) {
        return res.status(503).json({ message: "File uploads are unavailable" });
    }
};

const receiveSingleUpload = (req, res, next) => {
    upload.single("file")(req, res, async (error) => {
        if (!error) return next();
        let cleanupFailed = false;
        try {
            await removeStagedFile(req);
        } catch (cleanupError) {
            if (cleanupError.code !== "ENOENT") {
                cleanupFailed = true;
                logCleanupFailure();
            }
        }
        if (cleanupFailed) {
            return res.status(503).json({ message: "File upload could not be completed" });
        }
        const status = error.code === "LIMIT_FILE_SIZE" ? 413 :
            error.code === "UNSUPPORTED_UPLOAD_TYPE" ? 415 : 400;
        return res.status(status).json({ message: "File upload could not be accepted" });
    });
};

module.exports = {
    preparePrivateStaging,
    prepareStagingDirectories,
    assertSafeExistingPath,
    isUploadDeploymentEnabled,
    receiveSingleUpload,
    removeStagedFile,
    logCleanupFailure
};
