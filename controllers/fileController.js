const File = require("../models/File");
const {
    runAuditedTransaction,
    TRANSACTION_OUTCOMES,
    getAuditedTransactionOutcome
} = require("../services/auditedTransaction");
const { inspectStagedFile, sanitizeDisplayFilename } = require("../services/fileUploadValidation");
const { removeStagedFile, logCleanupFailure } = require("../middleware/uploadMiddleware");

const publicFile = (file) => ({
    _id: file._id,
    displayFilename: file.displayFilename,
    contentType: file.contentType,
    size: file.size,
    status: file.status
});

const createUploadController = ({
    FileModel = File,
    transaction = runAuditedTransaction,
    inspectFile = inspectStagedFile,
    cleanupFile = removeStagedFile,
    logger = logCleanupFailure
} = {}) => async (req, res) => {
    if (!req.file || !req.fileStorageKey || !req.fileStorageConfig || !req.user?._id) {
        return res.status(400).json({ message: "A valid file upload is required" });
    }

    let committed = false;
    let committedRecord;
    let transactionInvoked = false;
    try {
        const verified = await inspectFile(req.file.path, req.file.mimetype);
        const metadata = {
            owner: req.user._id,
            storageKey: req.fileStorageKey,
            displayFilename: sanitizeDisplayFilename(req.file.originalname),
            contentType: verified.contentType,
            size: verified.size,
            checksum: verified.checksum,
            status: "staged"
        };
        transactionInvoked = true;
        const created = await transaction({
            connection: FileModel.db,
            mutate: async (session) => {
                const [record] = await FileModel.create([metadata], { session });
                committedRecord = record;
                return record;
            },
            auditEvent: (record) => ({
                actor: req.user._id,
                action: "file.upload",
                targetType: "File",
                targetId: record._id,
                outcome: "success"
            }),
            onCleanupError: () => logger()
        });
        committed = true;
        req.auditRecorded = true;
        return res.status(201).json({
            message: "File uploaded successfully",
            file: publicFile(created)
        });
    } catch (error) {
        const transactionOutcome = getAuditedTransactionOutcome(error);
        // A cleanup error after commit is still a successful domain mutation.
        // Keep the staged file and return the existing success shape.
        if (transactionOutcome === TRANSACTION_OUTCOMES.COMMITTED && committedRecord) {
            req.auditRecorded = true;
            return res.status(201).json({
                message: "File uploaded successfully",
                file: publicFile(committedRecord)
            });
        }
        let cleanupFailed = false;
        // Before the transaction starts, or after an explicitly known
        // pre-commit failure, no committed File record can reference this file.
        // For uncertain or missing outcome information, preserve it for review.
        const cleanupIsSafe = !committed && (!transactionInvoked ||
            transactionOutcome === TRANSACTION_OUTCOMES.NOT_COMMITTED);
        if (cleanupIsSafe) {
            try {
                await cleanupFile(req);
            } catch (cleanupError) {
                if (cleanupError.code !== "ENOENT") {
                    cleanupFailed = true;
                    logger();
                }
            }
        }
        const status = cleanupFailed ? 503 : (error.statusCode === 415 ? 415 : 503);
        const message = transactionOutcome === TRANSACTION_OUTCOMES.UNCERTAIN
            ? "File upload outcome could not be confirmed. Check its status before retrying."
            : cleanupFailed ? "File upload could not be completed" :
                error.statusCode === 415 ? "Uploaded file content is not supported" : "File upload could not be completed";
        return res.status(status).json({
            message
        });
    }
};

module.exports = { uploadFile: createUploadController(), createUploadController, publicFile };
