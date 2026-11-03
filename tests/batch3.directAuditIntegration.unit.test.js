const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const User = require("../models/User");
const UserRole = require("../models/UserRole");
const Student = require("../models/student");
const AcademicYear = require("../models/AcademicYear");
const OrganizationalUnit = require("../models/OrganizationalUnit");
const Department = require("../models/Department");
const Program = require("../models/Program");
const AuditLog = require("../models/AuditLog");
const userController = require("../controllers/userController");
const studentController = require("../controllers/studentController");
const academicYearController = require("../controllers/academicYearController");
const organizationalUnitController = require("../controllers/organizationalUnitController");
const departmentController = require("../controllers/departmentController");
const programController = require("../controllers/programController");

const replace = (target, key, value) => {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, writable: true, value });
    return () => {
        if (descriptor) Object.defineProperty(target, key, descriptor);
        else delete target[key];
    };
};

const query = (value, events, label) => {
    const result = {
        session(session) { events.push([`${label}:read`, session]); return result; },
        select() { return result; },
        lean() { return result; },
        then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); }
    };
    return result;
};

const response = (events) => ({
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { events.push(["response", this.statusCode]); this.body = body; return this; }
});

const makeOperation = (name, invoke) => ({ name, invoke });

const makeOperations = (events, ids) => [
    makeOperation("User deletion", async (req, res, next) => {
        const targetUser = { _id: ids.target, disabledAt: null };
        const deleted = { _id: ids.target, name: "Legacy user" };
        const restores = [
            replace(User, "acquireReferenceLock", async (_id, session) => {
                events.push(["user-lock", session]);
                return true;
            }),
            replace(User, "findById", (id) => {
                assert.equal(id, ids.target.toString());
                return query(targetUser, events, "user-lookup");
            }),
            replace(Student, "findOne", () => query(null, events, "student-lookup")),
            replace(UserRole, "find", () => query([], events, "user-roles")),
            replace(User, "findByIdAndDelete", (id, options) => {
                events.push(["domain-write", options.session]);
                assert.equal(id, ids.target.toString());
                return query(deleted, events, "user-delete");
            })
        ];
        try {
            req.params = { id: ids.target.toString() };
            await userController.deleteUser(req, res);
        } finally {
            restores.reverse().forEach((restore) => restore());
        }
    }),
    makeOperation("Legacy User.role update", async (req, res) => {
        const updated = { _id: ids.target, role: "user" };
        let updateArguments;
        const restore = replace(User, "findByIdAndUpdate", (id, update, options) => {
            updateArguments = { id, update, options };
            events.push(["domain-write", options.session]);
            return query(updated, events, "user-role");
        });
        try {
            req.params = { id: ids.target.toString() };
            req.body = { role: "user" };
            await userController.updateUserRole(req, res);
            events.push(["legacy-role-args", updateArguments]);
        } finally { restore(); }
    }),
    makeOperation("Classless Student creation", async (req, res, next) => {
        const created = { _id: ids.target, class: null, section: null };
        const restore = replace(Student, "create", async (documents, options) => {
            events.push(["domain-write", options.session]);
            return [{ ...created, ...documents[0] }];
        });
        try {
            req.body = { name: "Test Student", age: 20, department: "CS", year: 1 };
            await studentController.createStudent(req, res, next);
        } finally { restore(); }
    }),
    makeOperation("Ordinary Student update", async (req, res, next) => {
        const updated = { _id: ids.target, name: "Updated Student" };
        const restore = replace(Student, "findByIdAndUpdate", (id, update, options) => {
            events.push(["domain-write", options.session]);
            return query(updated, events, "student-update");
        });
        try {
            req.params = { id: ids.target.toString() };
            req.body = { name: "Updated Student" };
            await studentController.updateStudent(req, res, next);
        } finally { restore(); }
    }),
    makeOperation("Academic-year creation", async (req, res, next) => {
        const priorFlags = [AcademicYear.nameIndexReady, AcademicYear.currentYearIndexReady];
        AcademicYear.nameIndexReady = true;
        AcademicYear.currentYearIndexReady = true;
        const restores = [
            replace(AcademicYear, "countDocuments", (filter = {}) => query(filter.isCurrent ? 1 : 2, events, "year-count")),
            replace(AcademicYear, "hasNormalizedName", async () => false),
            replace(AcademicYear, "aggregate", () => query([], events, "year-normalized-name")),
            replace(AcademicYear, "create", async (documents, options) => {
                events.push(["domain-write", options.session]);
                return [{ _id: ids.target, ...documents[0] }];
            })
        ];
        try {
            req.body = { name: "2030/2031", startDate: "2030-09-01", endDate: "2031-06-30" };
            await academicYearController.createAcademicYear(req, res, next);
        } finally {
            restores.reverse().forEach((restore) => restore());
            [AcademicYear.nameIndexReady, AcademicYear.currentYearIndexReady] = priorFlags;
        }
    }),
    makeOperation("Initial academic-year setup", async (req, res, next) => {
        const priorFlags = [AcademicYear.nameIndexReady, AcademicYear.currentYearIndexReady];
        AcademicYear.nameIndexReady = true;
        AcademicYear.currentYearIndexReady = true;
        const restores = [
            replace(AcademicYear, "countDocuments", () => query(0, events, "year-count")),
            replace(AcademicYear, "hasNormalizedName", async () => false),
            replace(AcademicYear, "aggregate", () => query([], events, "year-normalized-name")),
            replace(AcademicYear, "create", async (documents, options) => {
                events.push(["domain-write", options.session]);
                return [{ _id: ids.target, ...documents[0] }];
            })
        ];
        try {
            req.body = { name: "2030/2031", startDate: "2030-09-01", endDate: "2031-06-30" };
            await academicYearController.createAcademicYear(req, res, next);
        } finally {
            restores.reverse().forEach((restore) => restore());
            [AcademicYear.nameIndexReady, AcademicYear.currentYearIndexReady] = priorFlags;
        }
    }),
    makeOperation("Create academic year as current", async (req, res, next) => {
        const priorFlags = [AcademicYear.nameIndexReady, AcademicYear.currentYearIndexReady];
        AcademicYear.nameIndexReady = true;
        AcademicYear.currentYearIndexReady = true;
        const restores = [
            replace(AcademicYear, "countDocuments", (filter = {}) => query(filter.isCurrent ? 1 : 2, events, "year-count")),
            replace(AcademicYear, "hasNormalizedName", async () => false),
            replace(AcademicYear, "aggregate", () => query([], events, "year-normalized-name")),
            replace(AcademicYear, "updateMany", (_filter, _update, options) => {
                events.push(["related-write", options.session]);
                return Promise.resolve({ acknowledged: true });
            }),
            replace(AcademicYear, "create", async (documents, options) => {
                events.push(["domain-write", options.session]);
                return [{ _id: ids.target, ...documents[0] }];
            })
        ];
        try {
            req.body = { name: "2030/2031", startDate: "2030-09-01", endDate: "2031-06-30", isCurrent: true };
            await academicYearController.createAcademicYear(req, res, next);
        } finally {
            restores.reverse().forEach((restore) => restore());
            [AcademicYear.nameIndexReady, AcademicYear.currentYearIndexReady] = priorFlags;
        }
    }),
    makeOperation("Ordinary academic-year update", async (req, res, next) => {
        const priorFlags = [AcademicYear.nameIndexReady, AcademicYear.currentYearIndexReady];
        AcademicYear.nameIndexReady = true;
        AcademicYear.currentYearIndexReady = true;
        const existing = { _id: ids.target, name: "2030/2031", startDate: new Date("2030-09-01"), endDate: new Date("2031-06-30"), isCurrent: true };
        const restores = [
            replace(AcademicYear, "findById", () => query(existing, events, "year-find")),
            replace(AcademicYear, "countDocuments", (filter = {}) => query(filter.isCurrent ? 1 : 2, events, "year-count")),
            replace(AcademicYear, "hasNormalizedName", async () => false),
            replace(AcademicYear, "aggregate", () => query([], events, "year-normalized-name")),
            replace(AcademicYear, "findByIdAndUpdate", (id, update, options) => {
                events.push(["domain-write", options.session]);
                return query({ ...existing, ...update }, events, "year-update");
            })
        ];
        try {
            req.params = { id: ids.target.toString() };
            req.body = { name: "2030-2031" };
            await academicYearController.updateAcademicYear(req, res, next);
        } finally {
            restores.reverse().forEach((restore) => restore());
            [AcademicYear.nameIndexReady, AcademicYear.currentYearIndexReady] = priorFlags;
        }
    }),
    makeOperation("Organizational-unit creation", async (req, res, next) => {
        const priorReady = OrganizationalUnit.indexesReady;
        OrganizationalUnit.indexesReady = true;
        const restores = [
            replace(OrganizationalUnit, "aggregate", () => query([], events, "unit-normalized-code")),
            replace(OrganizationalUnit, "create", async (documents, options) => {
                events.push(["domain-write", options.session]);
                return [{ _id: ids.target, ...documents[0] }];
            })
        ];
        try {
            req.body = { name: "Engineering", code: "eng" };
            await organizationalUnitController.createOrganizationalUnit(req, res, next);
        } finally {
            restores.reverse().forEach((restore) => restore());
            OrganizationalUnit.indexesReady = priorReady;
        }
    }),
    makeOperation("Department creation", async (req, res, next) => {
        const priorReady = Department.indexesReady;
        Department.indexesReady = true;
        const restores = [
            replace(OrganizationalUnit, "findById", () => query({ _id: ids.parent }, events, "unit-parent")),
            replace(Department, "aggregate", () => query([], events, "department-normalized-code")),
            replace(Department, "create", async (documents, options) => {
                events.push(["domain-write", options.session]);
                return [{ _id: ids.target, ...documents[0] }];
            })
        ];
        try {
            req.body = { name: "Computer Science", code: "cs", organizationalUnit: ids.parent.toString() };
            await departmentController.createDepartment(req, res, next);
        } finally {
            restores.reverse().forEach((restore) => restore());
            Department.indexesReady = priorReady;
        }
    }),
    makeOperation("Program creation", async (req, res, next) => {
        const priorReady = Program.indexesReady;
        Program.indexesReady = true;
        const restores = [
            replace(Department, "findById", () => query({ _id: ids.parent }, events, "department-parent")),
            replace(Program, "aggregate", () => query([], events, "program-normalized-code")),
            replace(Program, "create", async (documents, options) => {
                events.push(["domain-write", options.session]);
                return [{ _id: ids.target, ...documents[0] }];
            })
        ];
        try {
            req.body = { name: "Software Engineering", code: "se", department: ids.parent.toString() };
            await programController.createProgram(req, res, next);
        } finally {
            restores.reverse().forEach((restore) => restore());
            Program.indexesReady = priorReady;
        }
    })
];

const runOperation = async (operationName, auditFailure) => {
    const events = [];
    const ids = { target: new mongoose.Types.ObjectId(), parent: new mongoose.Types.ObjectId() };
    const operation = makeOperations(events, ids).find((candidate) => candidate.name === operationName);
    const session = {
        startTransaction() { events.push(["start", this]); },
        async abortTransaction() { events.push(["abort", this]); },
        async commitTransaction() { events.push(["commit", this]); },
        async endSession() { events.push(["end", this]); }
    };
    const restoreSession = replace(User.db, "startSession", async () => session);
    const restoreAudit = replace(AuditLog, "create", async (documents, options) => {
        events.push(["audit", options.session]);
        if (auditFailure) throw auditFailure;
        return documents;
    });
    const req = { user: { _id: new mongoose.Types.ObjectId() } };
    const res = response(events);
    let forwardedError;
    try {
        await operation.invoke(req, res, (error) => { forwardedError = error; });
        return { events, session, req, res, forwardedError };
    } finally {
        restoreAudit();
        restoreSession();
    }
};

const operationNames = [
    "User deletion",
    "Legacy User.role update",
    "Classless Student creation",
    "Ordinary Student update",
    "Academic-year creation",
    "Initial academic-year setup",
    "Create academic year as current",
    "Ordinary academic-year update",
    "Organizational-unit creation",
    "Department creation",
    "Program creation"
];

for (const operationName of operationNames) {
    test(`${operationName}: mutation and audit use one session and response follows commit`, async () => {
        const result = await runOperation(operationName);
        assert.equal(result.req.auditRecorded, true);
        const mutation = result.events.find(([name]) => name === "domain-write");
        const audit = result.events.find(([name]) => name === "audit");
        const commitIndex = result.events.findIndex(([name]) => name === "commit");
        const responseIndex = result.events.findIndex(([name]) => name === "response");
        assert.ok(mutation, "expected a domain write");
        assert.equal(mutation[1], result.session);
        assert.equal(audit[1], result.session);
        assert.ok(commitIndex >= 0 && responseIndex > commitIndex);
        for (const [name, session] of result.events) {
            if (name.endsWith(":read")) assert.equal(session, result.session, `${name} must use the transaction session`);
            if (name === "related-write") assert.equal(session, result.session, `${name} must use the transaction session`);
        }
        const legacyRoleCall = result.events.find(([name]) => name === "legacy-role-args");
        if (legacyRoleCall) {
            assert.deepEqual(legacyRoleCall[1].update, { role: "user" });
            assert.equal(legacyRoleCall[1].options.session, result.session);
        }
    });

    test(`${operationName}: audit failure aborts and does not send success`, async () => {
        const failure = new Error("audit persistence failed");
        const result = await runOperation(operationName, failure);
        assert.ok(result.events.some(([name]) => name === "abort"));
        assert.ok(!result.events.some(([name]) => name === "commit"));
        assert.ok(!result.events.some(([name, status]) => name === "response" && status >= 200 && status < 300));
        assert.notEqual(result.req.auditRecorded, true);
    });
}
