const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const {
    runAuditedTransaction,
    TRANSACTION_OUTCOMES,
    getAuditedTransactionOutcome
} = require("../services/auditedTransaction");

const auditEvent = () => ({
    actor: new mongoose.Types.ObjectId(),
    action: "student.create",
    targetType: "Student",
    targetId: new mongoose.Types.ObjectId(),
    outcome: "success"
});

const fixture = ({
    mutationError,
    auditError,
    commitError,
    abortError,
    endError,
    order = []
} = {}) => {
    const session = {
        startTransaction() { order.push(["start", this]); },
        async abortTransaction() { order.push(["abort", this]); if (abortError) throw abortError; },
        async commitTransaction() { order.push(["commit", this]); if (commitError) throw commitError; },
        async endSession() { order.push(["end", this]); if (endError) throw endError; }
    };
    const connection = { startSession: async () => session };
    let auditCalls = 0;
    const auditModel = {
        db: connection,
        create: async (records, options) => {
            auditCalls += 1;
            order.push(["audit", options.session]);
            if (auditError) throw auditError;
            return records;
        }
    };
    return { session, connection, auditModel, get auditCalls() { return auditCalls; } };
};

test("domain mutation and audit share one session and return only after commit", async () => {
    const order = [];
    const deps = fixture({ order });
    let mutationSession;
    const result = await runAuditedTransaction({
        connection: deps.connection,
        auditModel: deps.auditModel,
        mutate: async (session) => { mutationSession = session; order.push(["mutate", session]); return { id: "record" }; },
        auditEvent: auditEvent()
    });
    assert.deepEqual(result, { id: "record" });
    assert.equal(mutationSession, deps.session);
    assert.deepEqual(order.map(([name]) => name), ["start", "mutate", "audit", "commit", "end"]);
    assert.ok(order.every(([name, session]) => name === "start" || name === "end" || session === deps.session));
    assert.equal(deps.auditCalls, 1);
});

test("audit failure attempts abort and rejects with the original error", async () => {
    const order = [];
    const failure = new Error("audit persistence failure");
    const deps = fixture({ auditError: failure, order });
    await assert.rejects(runAuditedTransaction({
        connection: deps.connection, auditModel: deps.auditModel,
        mutate: async () => "domain result", auditEvent: auditEvent()
    }), (error) => error === failure &&
        getAuditedTransactionOutcome(error) === TRANSACTION_OUTCOMES.NOT_COMMITTED);
    assert.deepEqual(order.map(([name]) => name), ["start", "audit", "abort", "end"]);
});

test("domain mutation failure prevents audit insertion and attempts abort", async () => {
    const order = [];
    const failure = new Error("domain mutation failed");
    const deps = fixture({ mutationError: failure, order });
    await assert.rejects(runAuditedTransaction({
        connection: deps.connection, auditModel: deps.auditModel,
        mutate: async () => { order.push(["mutate"]); throw failure; }, auditEvent: auditEvent()
    }), (error) => error === failure &&
        getAuditedTransactionOutcome(error) === TRANSACTION_OUTCOMES.NOT_COMMITTED);
    assert.equal(deps.auditCalls, 0);
    assert.deepEqual(order.map(([name]) => name), ["start", "mutate", "abort", "end"]);
});

test("commit failure is reported as uncertain and mutation is not retried", async () => {
    const order = [];
    const failure = new Error("commit failed");
    const deps = fixture({ commitError: failure, order });
    let mutationCalls = 0;
    let result;
    await assert.rejects((async () => {
        result = await runAuditedTransaction({
            connection: deps.connection, auditModel: deps.auditModel,
            mutate: async () => { mutationCalls += 1; return "must-not-return"; }, auditEvent: auditEvent()
        });
    })(), (error) => error.name === "TransactionOutcomeUncertainError" &&
        error.statusCode === 503 &&
        error.message === "The transaction outcome could not be confirmed. Verify the record before retrying." &&
        error.cause === failure &&
        getAuditedTransactionOutcome(error) === TRANSACTION_OUTCOMES.UNCERTAIN);
    assert.equal(result, undefined);
    assert.equal(mutationCalls, 1);
    assert.deepEqual(order.map(([name]) => name), ["start", "audit", "commit", "end"]);
});

test("session cleanup is attempted and its failure does not mask the primary error", async (t) => {
    await t.test("mutation error remains primary", async () => {
        const original = new Error("mutation failure"), cleanup = new Error("cleanup failure"), notices = [];
        const deps = fixture({ mutationError: original, endError: cleanup });
        await assert.rejects(runAuditedTransaction({
            connection: deps.connection, auditModel: deps.auditModel,
            mutate: async () => { throw original; }, auditEvent: auditEvent(), onCleanupError: (phase) => notices.push(phase)
        }), (error) => error === original &&
            getAuditedTransactionOutcome(error) === TRANSACTION_OUTCOMES.NOT_COMMITTED);
        assert.deepEqual(notices, ["session cleanup"]);
        assert.equal(deps.auditCalls, 0);
    });
    await t.test("audit error remains primary even when abort and cleanup fail", async () => {
        const original = new Error("audit failure"), notices = [];
        const deps = fixture({ auditError: original, abortError: new Error("abort failure"), endError: new Error("cleanup failure") });
        await assert.rejects(runAuditedTransaction({
            connection: deps.connection, auditModel: deps.auditModel,
            mutate: async () => 7, auditEvent: auditEvent(), onCleanupError: (phase) => notices.push(phase)
        }), (error) => error === original &&
            getAuditedTransactionOutcome(error) === TRANSACTION_OUTCOMES.NOT_COMMITTED);
        assert.deepEqual(notices, ["abort", "session cleanup"]);
    });
    await t.test("uncertain commit remains primary when cleanup also fails", async () => {
        const original = new Error("commit failure"), notices = [];
        const deps = fixture({ commitError: original, endError: new Error("cleanup failure") });
        await assert.rejects(runAuditedTransaction({
            connection: deps.connection, auditModel: deps.auditModel,
            mutate: async () => 3, auditEvent: auditEvent(), onCleanupError: (phase) => notices.push(phase)
        }), (error) => error.name === "TransactionOutcomeUncertainError" &&
            error.cause === original &&
            getAuditedTransactionOutcome(error) === TRANSACTION_OUTCOMES.UNCERTAIN);
        assert.deepEqual(notices, ["session cleanup"]);
    });
});

test("cleanup failure after confirmed commit logs and returns the committed result", async () => {
    const notices = [];
    const deps = fixture({ endError: new Error("cleanup failure") });
    const result = await runAuditedTransaction({
        connection: deps.connection, auditModel: deps.auditModel,
        mutate: async () => "committed value", auditEvent: auditEvent(),
        onCleanupError: (phase) => notices.push(phase)
    });
    assert.equal(result, "committed value");
    assert.deepEqual(notices, ["session cleanup after commit"]);
});

test("the helper rejects missing context and secret-bearing audit event fields", async () => {
    const deps = fixture();
    await assert.rejects(runAuditedTransaction({ mutate: async () => {}, auditEvent: auditEvent() }), /Mongoose connection/);
    await assert.rejects(runAuditedTransaction({
        connection: deps.connection, auditModel: deps.auditModel, mutate: async () => 1,
        auditEvent: { ...auditEvent(), nested: [{ verificationCode: "private" }] }
    }), /secret-bearing/);
    assert.equal(deps.auditCalls, 0);
});
