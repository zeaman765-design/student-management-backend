const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const Class = require("../models/Class");
const Section = require("../models/Section");
const AuditLog = require("../models/AuditLog");
const { createSection } = require("../controllers/sectionController");
const { auditSuccessfulMutation } = require("../middleware/permissionMiddleware");

const replace = (target, key, value) => {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, writable: true, value });
    return () => {
        if (descriptor) Object.defineProperty(target, key, descriptor);
        else delete target[key];
    };
};

const makeResponse = () => ({
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
});

const runSectionCreate = async ({ auditFailure } = {}) => {
    const events = [];
    const sectionId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const session = {
        startTransaction() { events.push(["start", this]); },
        async abortTransaction() { events.push(["abort", this]); },
        async commitTransaction() { events.push(["commit", this]); },
        async endSession() { events.push(["end", this]); }
    };
    const restores = [
        replace(Class.db, "startSession", async () => session),
        replace(Class, "findById", () => ({
            session: async (receivedSession) => {
                events.push(["class-read", receivedSession]);
                return { _id: classId };
            }
        })),
        replace(Class, "acquireReferenceLock", async (_id, receivedSession) => {
            events.push(["class-lock", receivedSession]);
            return true;
        }),
        replace(Section, "create", async (documents, options) => {
            events.push(["section-write", options.session]);
            return [{ _id: sectionId, ...documents[0] }];
        }),
        replace(AuditLog, "create", async (documents, options) => {
            events.push(["audit-write", options.session]);
            if (auditFailure) throw auditFailure;
            return documents;
        })
    ];

    const req = {
        body: { name: "Section A", classId: classId.toString() },
        user: { _id: actorId }
    };
    const res = makeResponse();
    let forwardedError;
    try {
        await createSection(req, res, (error) => { forwardedError = error; });
        return { req, res, events, session, sectionId, forwardedError };
    } finally {
        restores.reverse().forEach((restore) => restore());
    }
};

test("transactional Section creation passes one session to Class checks, write, and audit before responding", async () => {
    const result = await runSectionCreate();
    assert.equal(result.forwardedError, undefined);
    assert.equal(result.res.statusCode, 201);
    assert.equal(String(result.res.body._id), String(result.sectionId));
    assert.equal(result.req.auditRecorded, true);
    assert.deepEqual(result.events.map(([name]) => name), [
        "start", "class-read", "class-lock", "class-read", "section-write", "audit-write", "commit", "end"
    ]);
    for (const [name, usedSession] of result.events) {
        if (name !== "end") assert.equal(usedSession, result.session, `${name} must use the transaction session`);
    }
});

test("Section creation audit failure aborts and forwards an error without sending success", async () => {
    const failure = new Error("audit persistence failed");
    const result = await runSectionCreate({ auditFailure: failure });
    assert.equal(result.forwardedError, failure);
    assert.equal(result.res.statusCode, 200, "controller must not send an HTTP success response");
    assert.equal(result.res.body, undefined);
    assert.deepEqual(result.events.map(([name]) => name), [
        "start", "class-read", "class-lock", "class-read", "section-write", "audit-write", "abort", "end"
    ]);
    assert.equal(result.req.auditRecorded, undefined);
});

test("route audit wrapper skips persistence when the controller already audited its transaction", async () => {
    let auditCalls = 0;
    const restore = replace(AuditLog, "create", async () => { auditCalls += 1; return [{}]; });
    const req = { auditRecorded: true, user: { _id: new mongoose.Types.ObjectId() } };
    const res = makeResponse();
    try {
        await auditSuccessfulMutation("section.create", "Section")(
            async (_req, response) => response.status(201).json({ _id: new mongoose.Types.ObjectId() })
        )(req, res, (error) => { throw error; });
    } finally {
        restore();
    }
    assert.equal(res.statusCode, 201);
    assert.equal(auditCalls, 0);
});
