const AuditLog = require("../models/AuditLog");
const { createAuditEvent } = require("./auditService");

const OUTCOME_MARKER = Symbol("astu.auditedTransactionOutcome");
const TRANSACTION_OUTCOMES = Object.freeze({
    NOT_COMMITTED: "not-committed",
    UNCERTAIN: "uncertain",
    COMMITTED: "committed"
});

const tagOutcome = (error, outcome) => {
    if (error && (typeof error === "object" || typeof error === "function")) {
        try {
            Object.defineProperty(error, OUTCOME_MARKER, { value: outcome });
            return error;
        } catch (_) { /* wrap frozen or otherwise untaggable errors below */ }
    }
    const tagged = new Error("Audited transaction failed");
    tagged.name = "AuditedTransactionOutcomeError";
    tagged.cause = error;
    Object.defineProperty(tagged, OUTCOME_MARKER, { value: outcome });
    return tagged;
};

const getAuditedTransactionOutcome = (error) => error && error[OUTCOME_MARKER];
const preCommitTypeError = (message) => tagOutcome(new TypeError(message), TRANSACTION_OUTCOMES.NOT_COMMITTED);

const notify = (handler, phase) => {
    try {
        if (handler) handler(phase);
        else console.error(`Audited transaction ${phase} failed`);
    } catch (_) {
        // Diagnostics must never replace the transaction's primary outcome.
    }
};

/**
 * Run one domain mutation and its audit insert in the same transaction.
 * The mutation callback must pass the supplied session to every related read
 * and write. The audit event must contain only approved, allowlisted fields;
 * auditService validates it before persistence.
 *
 * The callback is deliberately not run through withTransaction(): the MongoDB
 * driver's helper may rerun callbacks. A manual transaction avoids repeating
 * application mutation logic. The driver may retry commitTransaction itself.
 * A resolved promise means commit was confirmed. Rejections carry a private
 * outcome marker so callers can distinguish safe pre-commit cleanup from an
 * uncertain commit result without changing ordinary error identity.
 */
const runAuditedTransaction = async ({
    connection,
    auditModel = AuditLog,
    mutate,
    auditEvent,
    onCleanupError
} = {}) => {
    if (!connection || typeof connection.startSession !== "function") {
        throw preCommitTypeError("A Mongoose connection with startSession is required");
    }
    if (!auditModel || typeof auditModel.create !== "function") {
        throw preCommitTypeError("An AuditLog model is required");
    }
    if (auditModel.db && auditModel.db !== connection) {
        throw preCommitTypeError("The AuditLog model must use the supplied Mongoose connection");
    }
    if (typeof mutate !== "function") throw preCommitTypeError("A domain mutation callback is required");
    if (!auditEvent || (typeof auditEvent !== "object" && typeof auditEvent !== "function") || Array.isArray(auditEvent)) {
        throw preCommitTypeError("An approved audit event or event builder is required");
    }

    let session;
    let primaryError;
    let commitAttempted = false;
    let result;
    try {
        session = await connection.startSession();
        session.startTransaction();

        try {
            result = await mutate(session);
            const event = typeof auditEvent === "function" ? await auditEvent(result) : auditEvent;
            await createAuditEvent(event, { Model: auditModel, session });
        } catch (error) {
            primaryError = error;
            try {
                await session.abortTransaction();
            } catch (_) {
                notify(onCleanupError, "abort");
            }
            throw error;
        }

        // Do not rerun mutation/audit on commit errors. The commit result may be
        // ambiguous, so an abort cannot safely be treated as rollback proof.
        commitAttempted = true;
        try {
            await session.commitTransaction();
        } catch (error) {
            const uncertainError = new Error("The transaction outcome could not be confirmed. Verify the record before retrying.");
            uncertainError.name = "TransactionOutcomeUncertainError";
            uncertainError.statusCode = 503;
            uncertainError.cause = error;
            throw tagOutcome(uncertainError, TRANSACTION_OUTCOMES.UNCERTAIN);
        }
        return result;
    } catch (error) {
        primaryError = primaryError || error;
        throw getAuditedTransactionOutcome(error)
            ? error
            : tagOutcome(error, commitAttempted ? TRANSACTION_OUTCOMES.UNCERTAIN : TRANSACTION_OUTCOMES.NOT_COMMITTED);
    } finally {
        if (session) {
            try {
                await session.endSession();
            } catch (_) {
                if (primaryError) {
                    notify(onCleanupError, "session cleanup");
                } else if (commitAttempted) {
                    notify(onCleanupError, "session cleanup after commit");
                    // Commit already succeeded. Cleanup trouble is observable
                    // through diagnostics, but must not turn a committed
                    // mutation into an error response.
                } else {
                    notify(onCleanupError, "session cleanup");
                    const cleanupError = new Error("The transaction session could not be closed");
                    cleanupError.name = "SessionCleanupError";
                    throw tagOutcome(cleanupError, TRANSACTION_OUTCOMES.NOT_COMMITTED);
                }
            }
        }
    }
};

module.exports = {
    runAuditedTransaction,
    TRANSACTION_OUTCOMES,
    getAuditedTransactionOutcome
};
