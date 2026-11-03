const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const AcademicYear = require("../../models/AcademicYear");
const Class = require("../../models/Class");
const Department = require("../../models/Department");
const File = require("../../models/File");
const LecturerInvitation = require("../../models/LecturerInvitation");
const OrganizationalUnit = require("../../models/OrganizationalUnit");
const Permission = require("../../models/Permission");
const Program = require("../../models/Program");
const Role = require("../../models/Role");
const RolePermission = require("../../models/RolePermission");
const Section = require("../../models/Section");
const Student = require("../../models/student");
const StudentVerification = require("../../models/StudentVerification");
const User = require("../../models/User");
const UserRole = require("../../models/UserRole");
const AuditLog = require("../../models/AuditLog");
const { parseConfiguredMongoTarget } = require("../../scripts/ensureFileIndexes");

const EXPECTED_DATABASE = "astu_batch1_test";

const getTestCollections = () => new Map([
    ["User", User],
    ["Student", Student],
    ["Section", Section],
    ["AcademicYear", AcademicYear],
    ["Class", Class],
    ["OrganizationalUnit", OrganizationalUnit],
    ["Department", Department],
    ["Program", Program],
    ["File", File],
    ["Role", Role],
    ["Permission", Permission],
    ["RolePermission", RolePermission],
    ["UserRole", UserRole],
    ["StudentVerification", StudentVerification],
    ["LecturerInvitation", LecturerInvitation],
    ["AuditLog", AuditLog]
]);

const trackedRecords = new Map();
let originalAuditCreate;

const getApprovedTestHost = () => {
    const host = process.env.ASTU_TEST_MONGODB_HOST;
    if (typeof host !== "string") {
        throw new Error("ASTU_TEST_MONGODB_HOST must explicitly name the approved test cluster");
    }
    if (host.length === 0 || host !== host.trim()) {
        throw new Error("ASTU_TEST_MONGODB_HOST must be a non-empty hostname without surrounding whitespace");
    }
    if (!host.toLowerCase().endsWith(".mongodb.net")) {
        throw new Error("ASTU_TEST_MONGODB_HOST must be an approved Atlas hostname");
    }
    return host.toLowerCase();
};

const validateTestUri = () => {
    if (process.env.ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE !== "1") {
        throw new Error("ASTU_CONFIRM_DISPOSABLE_TEST_DATABASE=1 is required to authorize test execution against the target database");
    }
    const uri = process.env.ASTU_TEST_MONGODB_URI;
    if (typeof uri !== "string") {
        throw new Error("ASTU_TEST_MONGODB_URI is required");
    }
    if (uri.length === 0 || uri !== uri.trim()) {
        throw new Error("ASTU_TEST_MONGODB_URI must not be empty or contain surrounding whitespace");
    }
    if (uri === process.env.MONGODB_URI) {
        throw new Error("ASTU_TEST_MONGODB_URI must not be the application's MONGODB_URI");
    }

    const approvedHost = getApprovedTestHost();
    let parsed;
    let testTarget;
    try {
        parsed = new URL(uri);
        testTarget = parseConfiguredMongoTarget(uri);
    } catch (_) {
        throw new Error("ASTU_TEST_MONGODB_URI must be a valid Atlas SRV URI");
    }
    if (parsed.protocol !== "mongodb+srv:") {
        throw new Error("ASTU_TEST_MONGODB_URI must use the Atlas mongodb+srv scheme");
    }
    if (testTarget.clusterHost !== approvedHost) {
        throw new Error("ASTU_TEST_MONGODB_URI host does not match ASTU_TEST_MONGODB_HOST");
    }
    if (parsed.port !== "") {
        throw new Error("Atlas SRV URIs must not specify a port");
    }
    if (testTarget.databaseName !== EXPECTED_DATABASE) {
        throw new Error(`ASTU_TEST_MONGODB_URI must target only ${EXPECTED_DATABASE}`);
    }
    if (parsed.hash !== "") {
        throw new Error("ASTU_TEST_MONGODB_URI must not contain a fragment");
    }

    const applicationUri = process.env.MONGODB_URI;
    if (typeof applicationUri === "string" && applicationUri.length > 0) {
        if (uri === applicationUri) {
            throw new Error("ASTU_TEST_MONGODB_URI must not be the application's MONGODB_URI");
        }

        let applicationTarget;
        try {
            applicationTarget = parseConfiguredMongoTarget(applicationUri);
        } catch (_) {
            throw new Error("MONGODB_URI target cannot be safely compared with the test target");
        }
        if (applicationTarget.databaseName === testTarget.databaseName &&
            applicationTarget.clusterHost === testTarget.clusterHost) {
            throw new Error("ASTU_TEST_MONGODB_URI must not target the application's database and host");
        }
    }
    return uri;
};

const assertSafeConnection = () => {
    assert.equal(mongoose.connection.name, EXPECTED_DATABASE,
        "Refusing database operations outside astu_batch1_test");
};

const startAuditTracking = () => {
    if (originalAuditCreate) return;
    originalAuditCreate = AuditLog.create;
    AuditLog.create = async function trackedAuditCreate(...args) {
        const result = await originalAuditCreate.apply(this, args);
        for (const record of Array.isArray(result) ? result : [result]) {
            if (record && record._id) trackTestRecord(AuditLog, record._id);
        }
        return result;
    };
};

const stopAuditTracking = () => {
    if (!originalAuditCreate) return;
    AuditLog.create = originalAuditCreate;
    originalAuditCreate = undefined;
};

const connectTestDatabase = async () => {
    const uri = validateTestUri();
    await mongoose.connect(uri, { autoIndex: false, monitorCommands: true });

    try {
        assertSafeConnection();
        const hello = await mongoose.connection.db.admin().command({ hello: 1 });
        const hasReplicaSet = typeof hello.setName === "string" && hello.setName.length > 0;
        assert.ok(hasReplicaSet,
            "Refusing to run unless MongoDB reports a replica-set topology");
        assert.ok(Number.isFinite(hello.logicalSessionTimeoutMinutes),
            "Refusing to run unless MongoDB sessions are available for transactions");
        assert.ok(Number.isInteger(hello.maxWireVersion) && hello.maxWireVersion >= 7,
            "Refusing to run unless MongoDB supports multi-document transactions");

        // A fresh disposable database is required. This prevents the test suite
        // from clearing or overwriting pre-existing records, even in the test DB.
        const testCollections = getTestCollections();
        for (const Model of testCollections.values()) {
            const count = await Model.countDocuments();
            assert.equal(count, 0,
                `Refusing to run: ${Model.collection.name} already contains records in the test database`);
        }
        startAuditTracking();
    } catch (error) {
        await mongoose.disconnect();
        throw error;
    }
};

const trackTestRecord = (Model, id) => {
    assertSafeConnection();
    assert.ok(getTestCollections().has(Model.modelName), `Unapproved test collection: ${Model.modelName}`);
    if (!trackedRecords.has(Model.modelName)) trackedRecords.set(Model.modelName, new Set());
    trackedRecords.get(Model.modelName).add(String(id));
};

const cleanupTestRecords = async () => {
    assertSafeConnection();
    const testCollections = getTestCollections();
    const cleanupOrder = [
        "StudentVerification", "LecturerInvitation", "AuditLog", "File", "UserRole",
        "RolePermission", "Permission", "Role", "Student", "Section", "Class",
        "Program", "Department", "OrganizationalUnit", "AcademicYear", "User"
    ];
    for (const modelName of cleanupOrder) {
        const ids = trackedRecords.get(modelName);
        if (!ids || ids.size === 0) continue;
        const Model = testCollections.get(modelName);
        for (const id of ids) {
            await Model.collection.deleteOne({ _id: new mongoose.Types.ObjectId(id) });
        }
        ids.clear();
    }
};

module.exports = {
    mongoose,
    connectTestDatabase,
    validateTestUri,
    assertSafeConnection,
    trackTestRecord,
    cleanupTestRecords,
    stopAuditTracking
};
