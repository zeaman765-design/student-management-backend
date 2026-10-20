const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const Class = require("../models/Class");
const Section = require("../models/Section");
const AcademicYear = require("../models/AcademicYear");
const AuditLog = require("../models/AuditLog");
const { getAllClasses, createClass } = require("../controllers/classController");
const { getAllSections } = require("../controllers/sectionController");

const replace = (target, key, value) => {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, writable: true, value });
    return () => {
        if (descriptor) Object.defineProperty(target, key, descriptor);
        else delete target[key];
    };
};

const response = () => ({
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
});

// Emulate Mongoose's inclusion projection for populated documents: the
// selected fields survive, _id survives by default, and email is omitted
// whenever it is not in the projection.
const applyProjection = (value, projection) => {
    if (!value || typeof value !== "object") return value;
    const selected = String(projection).split(/\s+/).filter((field) => field && !field.startsWith("-"));
    const projected = { _id: value._id };
    for (const field of selected) {
        if (field in value) projected[field] = value[field];
    }
    return projected;
};

const applyPopulates = (row, calls) => {
    const result = { ...row };
    for (const [field, projection] of calls) {
        if (result[field] && typeof result[field] === "object") {
            result[field] = applyProjection(result[field], projection);
        }
    }
    return result;
};

const makeFindQuery = (rows, calls) => {
    const query = {
        populate(field, projection) {
            calls.push([field, projection]);
            return query;
        },
        sort() {
            return Promise.resolve(rows.map((row) => applyPopulates(row, calls)));
        }
    };
    return query;
};

const makePopulateQuery = (row, calls) => {
    const query = {
        populate(field, projection) {
            calls.push([field, projection]);
            return query;
        },
        then(resolve, reject) {
            return Promise.resolve(applyPopulates(row, calls)).then(resolve, reject);
        }
    };
    return query;
};

test("class list populates createdBy without email", async () => {
    const populateCalls = [];
    const classes = [{
        _id: "class-1",
        name: "Grade 10",
        academicYear: {
            _id: "year-1",
            name: "2025/2026",
            startDate: new Date("2025-09-01T00:00:00Z"),
            endDate: new Date("2026-06-30T00:00:00Z"),
            isCurrent: true
        },
        createdBy: {
            _id: "user-1",
            name: "Staff Member",
            email: "staff@example.test"
        }
    }];
    const restore = replace(Class, "find", () => makeFindQuery(classes, populateCalls));

    try {
        const res = response();
        await getAllClasses({}, res, () => {});

        assert.equal(res.statusCode, 200);
        assert.deepEqual(populateCalls, [
            ["academicYear", "name startDate endDate isCurrent"],
            ["createdBy", "name"]
        ]);
        assert.equal(res.body[0].academicYear.name, "2025/2026");
        assert.equal(res.body[0].createdBy.name, "Staff Member");
        assert.equal("email" in res.body[0].createdBy, false);
    } finally {
        restore();
    }
});

test("section list populates createdBy without email", async () => {
    const populateCalls = [];
    const sections = [{
        _id: "section-1",
        name: "Section A",
        capacity: 40,
        class: {
            _id: "class-1",
            name: "Grade 10",
            academicYear: "year-1"
        },
        createdBy: {
            _id: "user-1",
            name: "Staff Member",
            email: "staff@example.test"
        }
    }];
    const restore = replace(Section, "find", () => makeFindQuery(sections, populateCalls));

    try {
        const res = response();
        await getAllSections({}, res, () => {});

        assert.equal(res.statusCode, 200);
        assert.deepEqual(populateCalls, [
            ["class", "name academicYear"],
            ["createdBy", "name"]
        ]);
        assert.equal(res.body[0].class.name, "Grade 10");
        assert.equal(res.body[0].capacity, 40);
        assert.equal(res.body[0].createdBy.name, "Staff Member");
        assert.equal("email" in res.body[0].createdBy, false);
    } finally {
        restore();
    }
});

test("class creation response populates createdBy without email", async () => {
    const yearId = new mongoose.Types.ObjectId();
    const classId = new mongoose.Types.ObjectId();
    const actorId = new mongoose.Types.ObjectId();
    const session = {
        startTransaction() {},
        async abortTransaction() {},
        async commitTransaction() {},
        async endSession() {}
    };
    const populateCalls = [];
    const populatedClass = {
        _id: classId,
        name: "Grade 10",
        academicYear: {
            _id: yearId,
            name: "2025/2026",
            startDate: new Date("2025-09-01T00:00:00Z"),
            endDate: new Date("2026-06-30T00:00:00Z"),
            isCurrent: true
        },
        createdBy: {
            _id: actorId,
            name: "Administrator",
            email: "admin@example.test"
        }
    };

    const restores = [
        replace(Class.db, "startSession", async () => session),
        replace(AcademicYear, "findById", () => ({ session: async () => ({ _id: yearId }) })),
        replace(AcademicYear, "acquireReferenceLock", async () => true),
        replace(Class, "create", async (documents) => [{ _id: classId, ...documents[0] }]),
        replace(Class, "findById", () => makePopulateQuery(populatedClass, populateCalls)),
        replace(AuditLog, "create", async (documents) => documents)
    ];

    try {
        const res = response();
        const forwarded = [];
        await createClass({
            body: { name: "Grade 10", academicYear: yearId.toString() },
            user: { _id: actorId, userId: actorId }
        }, res, (error) => { if (error) forwarded.push(error); });

        assert.deepEqual(forwarded, []);
        assert.equal(res.statusCode, 201);
        assert.deepEqual(populateCalls, [
            ["academicYear", "name startDate endDate isCurrent"],
            ["createdBy", "name"]
        ]);
        assert.equal(res.body.createdBy.name, "Administrator");
        assert.equal("email" in res.body.createdBy, false);
        assert.equal(res.body.academicYear.name, "2025/2026");
    } finally {
        restores.reverse().forEach((undo) => undo());
    }
});
