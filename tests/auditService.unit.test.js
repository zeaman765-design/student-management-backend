const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const { createAuditEvent } = require("../services/auditService");

test("audit service awaits persistence and forwards an optional transaction session", async () => {
    let resolveWrite;
    let settled = false;
    let received;
    const pendingWrite = new Promise((resolve) => { resolveWrite = resolve; });
    const session = { marker: "session" };
    const targetId = new mongoose.Types.ObjectId();
    const subjectUserId = new mongoose.Types.ObjectId();
    const roleId = new mongoose.Types.ObjectId();
    const actor = new mongoose.Types.ObjectId();
    const Model = {
        create: async (documents, options) => {
            received = { documents, options };
            await pendingWrite;
            return [documents[0]];
        }
    };
    const operation = createAuditEvent({
        actor, action: "role.grant", targetType: "UserRole", targetId,
        subjectUserId, roleId, outcome: "success", reason: "owner_approved"
    }, { Model, session }).then((result) => { settled = true; return result; });

    await Promise.resolve();
    assert.equal(settled, false, "Audit call must remain pending while storage is pending");
    assert.deepEqual(received.options, { session });
    assert.equal(received.documents[0].targetId, targetId.toHexString());
    assert.equal(received.documents[0].subjectUserId, subjectUserId);
    assert.equal(received.documents[0].roleId, roleId);
    assert.equal("metadata" in received.documents[0], false);
    resolveWrite();
    assert.equal((await operation).action, "role.grant");
});

test("role grant audit events require the assignment, user, role, actor, and owner approval", async () => {
    let writes = 0;
    const Model = { create: async (documents) => { writes += 1; return documents; } };
    const event = {
        actor: new mongoose.Types.ObjectId(),
        action: "role.grant",
        targetType: "UserRole",
        targetId: new mongoose.Types.ObjectId(),
        subjectUserId: new mongoose.Types.ObjectId(),
        roleId: new mongoose.Types.ObjectId(),
        outcome: "success",
        reason: "owner_approved"
    };
    const created = await createAuditEvent(event, { Model });
    assert.equal(created.subjectUserId, event.subjectUserId);
    assert.equal(created.roleId, event.roleId);

    for (const invalid of [
        { ...event, subjectUserId: undefined },
        { ...event, roleId: undefined },
        { ...event, targetType: "User" },
        { ...event, actor: undefined },
        { ...event, reason: "manual_review" },
        { ...event, action: "student.verify" },
        {
            action: "student.verify", targetType: "UserRole", outcome: "success"
        }
    ]) {
        await assert.rejects(createAuditEvent(invalid, { Model }), TypeError);
    }
    assert.equal(writes, 1, "Invalid role grant audit events must not be persisted");
});

test("role revocation audit events require the assignment, user, role, actor, and an approved reason", async () => {
    let writes = 0;
    const Model = { create: async (documents) => { writes += 1; return documents; } };
    const event = {
        actor: new mongoose.Types.ObjectId(),
        action: "role.revoke",
        targetType: "UserRole",
        targetId: new mongoose.Types.ObjectId(),
        subjectUserId: new mongoose.Types.ObjectId(),
        roleId: new mongoose.Types.ObjectId(),
        outcome: "success",
        reason: "manual_review"
    };

    const created = await createAuditEvent(event, { Model });
    assert.equal(created.action, "role.revoke");
    assert.equal(created.targetId, event.targetId.toHexString());
    assert.equal(created.subjectUserId, event.subjectUserId);
    assert.equal(created.roleId, event.roleId);
    assert.equal(created.reason, "manual_review");

    for (const invalid of [
        { ...event, targetId: undefined },
        { ...event, subjectUserId: undefined },
        { ...event, roleId: undefined },
        { ...event, actor: undefined },
        { ...event, targetType: "User" },
        { ...event, outcome: "failure" },
        { ...event, reason: undefined },
        { ...event, reason: "not_approved" },
        { ...event, targetId: event.targetId.toHexString() },
        { ...event, subjectUserId: event.subjectUserId.toHexString() },
        { ...event, roleId: event.roleId.toHexString() },
        { ...event, roleKey: "system_admin" }
    ]) {
        await assert.rejects(createAuditEvent(invalid, { Model }), TypeError);
    }
    assert.equal(writes, 1, "Invalid role revocation audit events must not be persisted");
});

test("audit persistence errors propagate to the caller", async () => {
    const failure = new Error("audit storage unavailable");
    await assert.rejects(createAuditEvent({
        action: "student.verify", targetType: "Student", outcome: "failure"
    }, { Model: { create: async () => { throw failure; } } }), failure);
});

test("audit events reject unknown and recursively secret-bearing fields", async () => {
    let writes = 0;
    const Model = { create: async () => { writes += 1; return [{}]; } };
    await assert.rejects(createAuditEvent({
        action: "student.verify", targetType: "Student", outcome: "failure",
        nested: [{ safe: [{ invitationToken: "do-not-print-this-value" }] }]
    }, { Model }), /secret-bearing/);
    await assert.rejects(createAuditEvent({
        action: "student.verify", targetType: "Student", outcome: "failure", arbitrary: "value"
    }, { Model }), /not allowed/);
    assert.equal(writes, 0, "Rejected audit events must never be persisted");
});

test("audit service rejects secret-like values in allowed strings without logging them", async () => {
    let writes = 0;
    const Model = { create: async () => { writes += 1; return [{}]; } };
    const events = [
        { action: "password-change", targetType: "User", outcome: "success" },
        { action: "student.verify", targetType: "Student", outcome: "success", reason: "verification code 654321" },
        { action: "student.verify", targetType: "Student", outcome: "success", requestId: "Authorization: Bearer abc.def.ghi" },
        { action: "student.verify", targetType: "Student", outcome: "success", targetId: "A".repeat(40) },
        { action: "student.verify", targetType: "Student", outcome: "success", reason: "rawsecretvalue" },
        { action: "student.verify", targetType: "Student", outcome: "success", requestId: "3b241101-e2bb-4255-8caf-4136c566a962" }
    ];

    for (const event of events) {
        await assert.rejects(createAuditEvent(event, { Model }), (error) => {
            assert.equal(error.message.includes("654321"), false);
            assert.equal(error.message.includes("abc.def.ghi"), false);
            assert.equal(error.message.includes("A".repeat(40)), false);
            return error instanceof TypeError;
        });
    }
    assert.equal(writes, 0, "Secret-like audit events must not reach model.create");
});

test("publication audit actions accept only their narrow action and outcome combinations", async () => {
    const targetId = new mongoose.Types.ObjectId();
    const actor = new mongoose.Types.ObjectId();
    const written = [];
    const Model = { create: async (documents) => { written.push(documents[0]); return documents; } };
    const actions = [
        ["file.publish.start", "success"],
        ["file.publish.complete", "success"],
        ["file.publish.failure", "failure"]
    ];

    for (const [action, outcome] of actions) {
        await createAuditEvent({ actor, action, targetType: "File", targetId, outcome }, { Model });
    }
    assert.deepEqual(written.map((event) => event.action), actions.map(([action]) => action));
    for (const event of written) {
        assert.deepEqual(Object.keys(event).sort(), ["action", "actor", "outcome", "targetId", "targetType"]);
        assert.equal(event.targetId, targetId.toHexString());
    }

    await assert.rejects(createAuditEvent({
        actor, action: "file.publish.start", targetType: "File", targetId, outcome: "failure"
    }, { Model }), /outcome does not match/);
    await assert.rejects(createAuditEvent({
        actor, action: "file.publish.complete", targetType: "File", targetId, outcome: "success", storageKey: "a".repeat(64)
    }, { Model }), /secret-like|not allowed/);
    await assert.rejects(createAuditEvent({
        actor, action: "file.publish.failure", targetType: "File", targetId, outcome: "failure",
        reason: "raw filesystem error at C:\\private\\secret"
    }, { Model }), (error) => {
        assert.equal(error.message.includes("C:\\private"), false);
        assert.equal(error.message.includes("raw filesystem error"), false);
        return error instanceof TypeError;
    });
    await assert.rejects(createAuditEvent({
        actor, action: "file.publish.retry", targetType: "File", targetId, outcome: "success"
    }, { Model }), /not an approved code/);
    assert.equal(written.length, 3, "Rejected publication events must not be persisted");
});

test("section.update is an approved action and can be persisted", async () => {
    const targetId = new mongoose.Types.ObjectId();
    const actor = new mongoose.Types.ObjectId();
    let written = 0;
    const Model = { create: async (documents) => { written += 1; return documents; } };

    const created = await createAuditEvent({
        actor, action: "section.update", targetType: "Section", targetId, outcome: "success"
    }, { Model });
    assert.equal(created.action, "section.update");
    assert.equal(created.targetId, targetId.toHexString());
    assert.equal(written, 1);
});

test("section.delete is an approved action and can be persisted", async () => {
    const targetId = new mongoose.Types.ObjectId();
    const actor = new mongoose.Types.ObjectId();
    let written = 0;
    const Model = { create: async (documents) => { written += 1; return documents; } };

    const created = await createAuditEvent({
        actor, action: "section.delete", targetType: "Section", targetId, outcome: "success"
    }, { Model });
    assert.equal(created.action, "section.delete");
    assert.equal(created.targetId, targetId.toHexString());
    assert.equal(written, 1);

    // Unapproved action must not be accepted
    await assert.rejects(createAuditEvent({
        actor, action: "section.destroy", targetType: "Section", targetId, outcome: "success"
    }, { Model }), /not an approved code/);
    assert.equal(written, 1, "Unapproved action must not be persisted");
});
