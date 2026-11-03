const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const User = require("../models/User");
const UserRole = require("../models/UserRole");
const AuditLog = require("../models/AuditLog");
const Student = require("../models/student");
const userController = require("../controllers/userController");

const replace = (target, key, value) => {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, writable: true, value });
    return () => {
        if (descriptor) Object.defineProperty(target, key, descriptor);
        else delete target[key];
    };
};

const makeHarness = ({ commitError, endError, operation = "delete" } = {}) => {
    const events = [];
    const id = new mongoose.Types.ObjectId();
    const actor = new mongoose.Types.ObjectId();
    const session = {
        startTransaction() { events.push("start"); },
        async abortTransaction() { events.push("abort"); },
        async commitTransaction() {
            events.push("commit");
            if (commitError) throw commitError;
        },
        async endSession() {
            events.push("end");
            if (endError) throw endError;
        }
    };
    const record = { _id: id, role: "user" };
    const restore = [
        replace(User.db, "startSession", async () => session),
        replace(AuditLog, "create", async (_documents, options) => {
            events.push("audit");
            assert.equal(options.session, session);
            return _documents;
        })
    ];
    if (operation === "delete") {
        restore.push(replace(User, "acquireReferenceLock", async () => true));
        restore.push(replace(Student, "findOne", () => ({
            session() { return this; },
            select() { return this; },
            lean: async () => null
        })));
        restore.push(replace(User, "findById", () => ({
            select() { return this; },
            session() { return this; },
            lean: async () => record
        })));
        restore.push(replace(User, "findByIdAndDelete", async (_id, options) => {
            events.push("mutation");
            assert.equal(String(_id), id.toString());
            assert.equal(options.session, session);
            return record;
        }));
        restore.push(replace(UserRole, "find", () => ({
            select() { return this; },
            session() { return this; },
            lean: async () => []
        })));
    } else {
        restore.push(replace(User, "findByIdAndUpdate", (_id, _update, options) => {
            events.push("mutation");
            assert.equal(String(_id), id.toString());
            assert.equal(options.session, session);
            const result = {
                select() { return result; },
                then(resolve, reject) { return Promise.resolve(record).then(resolve, reject); }
            };
            return result;
        }));
    }

    const req = {
        params: { id: id.toString() },
        body: { role: "user" },
        user: { _id: actor }
    };
    const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(body) { events.push(["response", this.statusCode]); this.body = body; return this; }
    };
    const handler = operation === "delete" ? userController.deleteUser : userController.updateUserRole;
    return { events, req, res, handler, restore: () => restore.reverse().forEach((undo) => undo()) };
};

for (const operation of ["delete", "role update"]) {
    test(`User ${operation}: uncertain commit returns a generic indeterminate response`, async () => {
        const harness = makeHarness({ commitError: new Error("private database detail"), operation: operation === "delete" ? "delete" : "role" });
        try {
            await harness.handler(harness.req, harness.res, () => {});
            assert.equal(harness.res.statusCode, 503);
            assert.deepEqual(harness.res.body, {
                message: "The operation outcome could not be confirmed. Check the record before retrying."
            });
            assert.deepEqual(harness.events, ["start", "mutation", "audit", "commit", "end", ["response", 503]]);
            assert.equal(harness.req.auditRecorded, undefined);
            assert.doesNotMatch(JSON.stringify(harness.res.body), /private database detail/);
        } finally { harness.restore(); }
    });
}

test("User deletion: cleanup failure after confirmed commit preserves success response", async () => {
    const originalError = console.error;
    console.error = () => {};
    const harness = makeHarness({ endError: new Error("private cleanup detail") });
    try {
        await harness.handler(harness.req, harness.res, () => {});
        assert.equal(harness.res.statusCode, 200);
        assert.deepEqual(harness.res.body, { message: "User deleted successfully" });
        assert.equal(harness.req.auditRecorded, true);
        assert.deepEqual(harness.events, ["start", "mutation", "audit", "commit", "end", ["response", 200]]);
    } finally {
        console.error = originalError;
        harness.restore();
    }
});
