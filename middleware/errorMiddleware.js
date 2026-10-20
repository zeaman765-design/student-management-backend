const productionMessage = (status) => ({
    400: "Invalid request",
    401: "Authentication required",
    403: "Forbidden",
    404: "Not found",
    409: "The request conflicts with current data",
    413: "Request entity too large",
    415: "Unsupported media type",
    429: "Too many requests",
    503: "Service temporarily unavailable"
}[status] || (status >= 500 ? "Internal server error" : "Request could not be completed"));

const SAFE_ERROR_NAMES = new Set([
    "CastError", "ValidationError", "MongoConnectionError", "TransactionOutcomeUncertainError",
    "SessionCleanupError", "FilePublicationError", "RuntimeConfigurationError"
]);

const createErrorHandler = ({ logger = console, environment = process.env } = {}) => (err, req, res, next) => {
    const statusCandidate = err?.name === "CastError" ? 400 : err?.statusCode;
    const status = Number.isInteger(statusCandidate) && statusCandidate >= 400 && statusCandidate <= 599
        ? statusCandidate
        : 500;

    // Keep diagnostics useful without logging raw messages, stacks, request
    // data, filesystem paths, credentials, or personal information.
    if (status >= 500) {
        const category = SAFE_ERROR_NAMES.has(err?.name) ? err.name : "UnhandledError";
        try { logger.error("[api] request failed", { status, category }); } catch (_) { /* logging must not replace the response */ }
    }

    const message = environment.NODE_ENV === "production"
        ? (err?.name === "CastError" ? "Invalid ID" : productionMessage(status))
        : (err?.name === "CastError" ? "Invalid ID" : err?.message || "Something went wrong");
    return res.status(status).json({ message });
};

module.exports = createErrorHandler();
module.exports.createErrorHandler = createErrorHandler;
