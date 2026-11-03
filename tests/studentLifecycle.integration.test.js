// Student lifecycle integration tests are opt-in only. The guard must execute
// before dotenv or any model/database helper is loaded when the flag is absent.
// The helper strictly requires the approved test URI/host and an empty disposable
// database on a replica-set cluster.
const { test } = require("node:test");

const OPT_IN_ENV = "ASTU_RUN_STUDENT_LIFECYCLE_INTEGRATION";

if (process.env[OPT_IN_ENV] === "1") {
    runIntegrationTests();
} else {
    test("student lifecycle integration tests require explicit opt-in", {
        skip: `Set ${OPT_IN_ENV}=1 or use the dedicated runner.`
    }, () => { });
}

function runIntegrationTests() {
    require("dotenv").config();
    const assert = require("node:assert/strict");

    const AcademicYear = require("../models/AcademicYear");
    const Class = require("../models/Class");
    const Section = require("../models/Section");
    const Student = require("../models/student");
    const StudentVerification = require("../models/StudentVerification");
    const User = require("../models/User");
    const Role = require("../models/Role");
    const UserRole = require("../models/UserRole");
    const AuditLog = require("../models/AuditLog");

    const {
        createStudent,
        updateStudent,
        deleteStudent
    } = require("../controllers/studentController");
    const { updateSection } = require("../controllers/sectionController");
    const { deleteUser } = require("../controllers/userController");
    const { createStudentVerificationService } = require("../services/studentVerificationService");
    const { generateVerificationCode, digestVerificationCode } = require("../services/studentVerificationCrypto");

    const {
        mongoose,
        connectTestDatabase,
        assertSafeConnection,
        trackTestRecord,
        cleanupTestRecords,
        stopAuditTracking
    } = require("./helpers/testDatabase");

    const OPERATION_TIMEOUT_MS = 10000;
    const CLEANUP_TIMEOUT_MS = 5000;
    const activeSessions = new Set();
    const activeOperations = new Set();
    let databaseConnected = false;

    const withTimeout = (promise, label, timeoutMs = OPERATION_TIMEOUT_MS) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
        Promise.resolve(promise).then(
            (value) => { clearTimeout(timer); resolve(value); },
            (error) => { clearTimeout(timer); reject(error); }
        );
    });

    const trackSession = (session) => {
        if (!session) return session;
        activeSessions.add(session);
        const originalEndSession = session.endSession;
        session.endSession = async function (...args) {
            activeSessions.delete(session);
            if (typeof originalEndSession === "function") {
                return originalEndSession.apply(this, args);
            }
        };
        return session;
    };

    const abortActiveSessions = async () => {
        for (const session of [...activeSessions]) {
            try {
                if (!session.hasEnded && typeof session.inTransaction === "function" && session.inTransaction()) {
                    await withTimeout(
                        session.abortTransaction(),
                        "aborting pending test transaction",
                        CLEANUP_TIMEOUT_MS
                    ).catch(() => { });
                }
            } catch (_) { }
        }
    };

    const endActiveSessions = async () => {
        await abortActiveSessions();
        for (const session of [...activeSessions]) {
            try {
                if (!session.hasEnded && typeof session.endSession === "function") {
                    await withTimeout(
                        session.endSession(),
                        "ending pending test session",
                        CLEANUP_TIMEOUT_MS
                    ).catch(() => { });
                }
            } catch (_) { } finally {
                activeSessions.delete(session);
            }
        }
    };

    const startTogether = async (operations) => {
        let ready = 0;
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        const run = async (fn) => {
            ready += 1;
            if (ready === operations.length) release();
            await gate;
            return fn();
        };
        return Promise.allSettled(operations.map((op) => run(op)));
    };

    const callController = async (handler, req) => {
        const response = {
            statusCode: 200,
            body: undefined,
            responded: false,
            status(code) { this.statusCode = code; return this; },
            json(body) { this.body = body; this.responded = true; return this; }
        };
        let forwardedError;
        await handler(req, response, (error) => { forwardedError = error; });
        return { ...response, error: forwardedError };
    };

    const createDeclaredTestIndexes = async (Model) => {
        for (const [keys, options] of Model.schema.indexes()) {
            const name = options.name || Object.entries(keys).map(([field, direction]) => `${field}_${direction}`).join("_");
            const createOptions = Object.fromEntries(Object.entries(options)
                .filter(([option]) => !["_autoIndex", "background"].includes(option)));
            await Model.collection.createIndex(keys, { ...createOptions, name });
        }
    };

    // Fixture helpers
    const createTestUser = async ({ name = "Test User", email, role = "user" } = {}) => {
        const uniqueEmail = email || `user-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@astu.edu.et`;
        const user = await User.create({
            name,
            email: uniqueEmail.toLowerCase().trim(),
            password: "TestPassword123!Safe",
            role
        });
        trackTestRecord(User, user._id);
        return user;
    };

    const createTestAdmin = async ({ name = "Admin User", email } = {}) => {
        const actor = await createTestUser({ name, email });
        let adminRole = await Role.findOne({ key: "system_admin" });
        if (!adminRole) {
            adminRole = await Role.create({
                key: "system_admin",
                label: "System Administrator",
                active: true
            });
            trackTestRecord(Role, adminRole._id);
        }

        const assignment = await UserRole.create({
            user: actor._id,
            role: adminRole._id,
            status: "assigned",
            assignedBy: actor._id
        });
        trackTestRecord(UserRole, assignment._id);
        return actor;
    };

    const createAcademicHierarchy = async (admin, { isCurrent = false } = {}) => {
        const academicYear = await AcademicYear.create({
            name: `AY-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            startDate: new Date("2026-09-01"),
            endDate: new Date("2027-06-30"),
            isCurrent: Boolean(isCurrent)
        });
        trackTestRecord(AcademicYear, academicYear._id);

        const classRecord = await Class.create({
            name: `Class-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            academicYear: academicYear._id,
            createdBy: admin._id
        });
        trackTestRecord(Class, classRecord._id);

        const sectionRecord = await Section.create({
            name: `Sec-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            class: classRecord._id,
            capacity: 30,
            createdBy: admin._id
        });
        trackTestRecord(Section, sectionRecord._id);

        return { academicYear, classRecord, sectionRecord };
    };

    test.before(async () => {
        await connectTestDatabase();
        databaseConnected = true;

        const originalStart = mongoose.connection.startSession.bind(mongoose.connection);
        mongoose.connection.startSession = async function (...args) {
            const session = await originalStart(...args);
            return trackSession(session);
        };

        for (const Model of [AcademicYear, Class, Section, Student, StudentVerification, User, Role, UserRole, AuditLog]) {
            await createDeclaredTestIndexes(Model);
        }
    });

    test("Scenario 1: Student creation with valid AcademicYear, Class, and Section references", async () => {
        const admin = await createTestAdmin();
        const { academicYear, classRecord, sectionRecord } = await createAcademicHierarchy(admin, { isCurrent: true });

        const req = {
            user: { _id: admin._id, userId: String(admin._id) },
            body: {
                name: "Abebe Kebede",
                age: 20,
                department: "Software Engineering",
                year: 2,
                class: String(classRecord._id),
                section: String(sectionRecord._id)
            }
        };

        const res = await callController(createStudent, req);
        assert.equal(res.error, undefined);
        assert.ok([200, 201].includes(res.statusCode), `Expected 200 or 201, got ${res.statusCode}`);
        assert.ok(res.body && res.body._id, "Created student must have _id");

        trackTestRecord(Student, res.body._id);

        const persisted = await Student.findById(res.body._id);
        assert.ok(persisted, "Student document must be persisted in database");
        assert.equal(String(persisted.class), String(classRecord._id));
        assert.equal(String(persisted.section), String(sectionRecord._id));

        const audit = await AuditLog.findOne({ targetId: res.body._id, action: "student.create" });
        assert.ok(audit, "Audited transaction must record student.create audit log");
        assert.equal(String(audit.actor), String(admin._id));
    });

    test("Scenario 2: Concurrent enrollment attempts competing for the final seat cannot exceed capacity", async () => {
        const admin = await createTestAdmin();
        const { classRecord } = await createAcademicHierarchy(admin);

        const tightSection = await Section.create({
            name: `TightSec-${Date.now()}`,
            class: classRecord._id,
            capacity: 1,
            createdBy: admin._id
        });
        trackTestRecord(Section, tightSection._id);

        const student1 = await Student.create({
            name: "Contender One",
            age: 21,
            department: "Electrical Engineering",
            year: 3
        });
        trackTestRecord(Student, student1._id);

        const student2 = await Student.create({
            name: "Contender Two",
            age: 22,
            department: "Electrical Engineering",
            year: 3
        });
        trackTestRecord(Student, student2._id);

        const enroll = (studentId) => callController(updateStudent, {
            user: { _id: admin._id, userId: String(admin._id) },
            params: { id: String(studentId) },
            body: {
                class: String(classRecord._id),
                section: String(tightSection._id)
            }
        });

        const [res1, res2] = await startTogether([
            () => enroll(student1._id),
            () => enroll(student2._id)
        ]);

        const outcomes = [res1, res2].map((r) => {
            if (r.status === "fulfilled") {
                const res = r.value;
                if (res.error) return { ok: false, status: res.error.statusCode || 500 };
                return { ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode };
            }
            return { ok: false, status: r.reason?.statusCode || 500 };
        });

        const successCount = outcomes.filter((o) => o.ok).length;
        const failureCount = outcomes.filter((o) => !o.ok).length;

        assert.equal(successCount, 1, "Exactly one student must succeed in enrolling into a 1-seat section");
        assert.equal(failureCount, 1, "The second concurrent enrollment must fail");

        const failureOutcome = outcomes.find((o) => !o.ok);
        assert.equal(failureOutcome.status, 409, "Rejected enrollment must return HTTP 409 Conflict");

        const enrolled = await Student.find({ section: tightSection._id });
        assert.equal(enrolled.length, 1, "Database invariant: enrolled count must not exceed capacity (1)");
    });

    test("Scenario 3: Section capacity reduction racing with student enrollment preserves capacity invariant", async () => {
        const admin = await createTestAdmin();
        const { classRecord } = await createAcademicHierarchy(admin);

        const section = await Section.create({
            name: `RaceSec-${Date.now()}`,
            class: classRecord._id,
            capacity: 5,
            createdBy: admin._id
        });
        trackTestRecord(Section, section._id);

        // Pre-enroll 4 students (1 seat remaining)
        for (let i = 1; i <= 4; i++) {
            const preStudent = await Student.create({
                name: `Pre-enrolled ${i}`,
                age: 20 + i,
                department: "Civil Engineering",
                year: 1,
                class: classRecord._id,
                section: section._id
            });
            trackTestRecord(Student, preStudent._id);
        }

        const candidateStudent = await Student.create({
            name: "Candidate Five",
            age: 21,
            department: "Civil Engineering",
            year: 1
        });
        trackTestRecord(Student, candidateStudent._id);

        const reduceCapacity = () => callController(updateSection, {
            user: { _id: admin._id, userId: String(admin._id) },
            params: { id: String(section._id) },
            body: { capacity: 4 }
        });

        const enrollCandidate = () => callController(updateStudent, {
            user: { _id: admin._id, userId: String(admin._id) },
            params: { id: String(candidateStudent._id) },
            body: {
                class: String(classRecord._id),
                section: String(section._id)
            }
        });

        const [reduceResult, enrollResult] = await startTogether([
            () => reduceCapacity(),
            () => enrollCandidate()
        ]);

        const extractStatus = (result, operationName) => {
            if (result.status === "rejected") {
                assert.fail(`${operationName} operation was unexpectedly rejected: ${result.reason?.message || result.reason}`);
            }
            const response = result.value;
            return response.error?.statusCode || response.statusCode;
        };

        const reduceStatus = extractStatus(reduceResult, "reduceCapacity");
        const enrollStatus = extractStatus(enrollResult, "enrollCandidate");

        assert.ok(
            [200, 409].includes(reduceStatus),
            `reduceCapacity returned unexpected status ${reduceStatus}; expected 200 or 409`
        );
        assert.ok(
            [200, 409].includes(enrollStatus),
            `enrollCandidate returned unexpected status ${enrollStatus}; expected 200 or 409`
        );

        const finalSection = await Section.findById(section._id);
        const finalEnrolledCount = await Student.countDocuments({ section: section._id });

        assert.ok(
            finalEnrolledCount <= finalSection.capacity,
            `Capacity invariant violated: ${finalEnrolledCount} enrolled vs ${finalSection.capacity} capacity`
        );
    });

    test("Scenario 4: Student deletion is rejected when a protected linked user or verified identity exists", async () => {
        const admin = await createTestAdmin();
        const claimantUser = await createTestUser({ name: "Claimant User" });

        const protectedStudent = await Student.create({
            name: "Protected Student",
            age: 22,
            department: "Chemical Engineering",
            year: 4,
            linkedUser: claimantUser._id,
            identityVerifiedAt: new Date(),
            identityVerifiedBy: admin._id
        });
        trackTestRecord(Student, protectedStudent._id);

        const res = await callController(deleteStudent, {
            user: { _id: admin._id, userId: String(admin._id) },
            params: { id: String(protectedStudent._id) }
        });

        assert.equal(res.statusCode, 409);
        assert.match(res.body.message, /Cannot delete student with an active linked user account or verified identity/);

        const stillExists = await Student.findById(protectedStudent._id);
        assert.ok(stillExists, "Protected student record must not be deleted");
    });

    test("Scenario 5: Permitted deletion of an unlinked student deletes record, clears challenges, and records audit", async () => {
        const admin = await createTestAdmin();
        const { classRecord, sectionRecord } = await createAcademicHierarchy(admin);

        const unlinkedStudent = await Student.create({
            name: "Deletable Student",
            age: 19,
            department: "Architecture",
            year: 1,
            class: classRecord._id,
            section: sectionRecord._id
        });
        trackTestRecord(Student, unlinkedStudent._id);

        const intendedUser = await createTestUser({ name: "Intended User" });
        const pendingChallenge = await StudentVerification.create({
            student: unlinkedStudent._id,
            intendedUser: intendedUser._id,
            challengeId: `chal-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            codeDigest: "d".repeat(64),
            issuedAt: new Date(),
            issuedBy: admin._id,
            expiresAt: new Date(Date.now() + 15 * 60 * 1000)
        });
        trackTestRecord(StudentVerification, pendingChallenge._id);

        const res = await callController(deleteStudent, {
            user: { _id: admin._id, userId: String(admin._id) },
            params: { id: String(unlinkedStudent._id) }
        });

        assert.equal(res.statusCode, 200);
        assert.equal(res.body.message, "Student deleted successfully");

        const deleted = await Student.findById(unlinkedStudent._id);
        assert.equal(deleted, null, "Student document must be deleted from database");

        const remainingChallenges = await StudentVerification.find({ student: unlinkedStudent._id });
        assert.equal(remainingChallenges.length, 0, "Pending verification challenges must be cleaned up");

        const audit = await AuditLog.findOne({ targetId: unlinkedStudent._id, action: "student.delete" });
        assert.ok(audit, "Student deletion must record student.delete audit event");
        assert.equal(String(audit.actor), String(admin._id));
    });

    test("Scenario 6: User deletion racing with identity verification prevents orphaned Student.linkedUser relationship", async () => {
        const admin = await createTestAdmin();
        const targetUser = await createTestUser({ name: "Racing User" });

        const student = await Student.create({
            name: "Candidate Student",
            age: 20,
            department: "Mechanical Engineering",
            year: 2
        });
        trackTestRecord(Student, student._id);

        const rawCode = generateVerificationCode();
        const codeDigest = digestVerificationCode(rawCode);
        const challengeUuid = `chal-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

        const verificationRecord = await StudentVerification.create({
            student: student._id,
            intendedUser: targetUser._id,
            challengeId: challengeUuid,
            codeDigest,
            issuedAt: new Date(),
            issuedBy: admin._id,
            expiresAt: new Date(Date.now() + 15 * 60 * 1000)
        });
        trackTestRecord(StudentVerification, verificationRecord._id);

        const verificationService = createStudentVerificationService();

        const deleteClaimant = () => callController(deleteUser, {
            user: { _id: admin._id, userId: String(admin._id) },
            params: { id: String(targetUser._id) }
        });

        const verifyClaimant = () => verificationService.verifyStudentChallenge({
            challengeId: challengeUuid,
            code: rawCode,
            claimantUserId: targetUser._id
        });

        await startTogether([
            () => deleteClaimant(),
            () => verifyClaimant().catch((err) => ({ error: err }))
        ]);

        const finalUser = await User.findById(targetUser._id);
        const finalStudent = await Student.findById(student._id);

        if (finalUser === null) {
            // User deletion won the race. Student must NOT be linked to the deleted user.
            assert.ok(!finalStudent.linkedUser, "Student must not be linked to deleted user");
        } else {
            // Verification won the race. Student is linked, and user deletion must have been blocked.
            assert.equal(
                String(finalStudent.linkedUser),
                String(finalUser._id),
                "When verification commits first, student must be linked to the user"
            );
        }

        // Strong invariant: It is mathematically impossible for the user to be deleted while the student is linked to that user.
        assert.ok(
            !(finalUser === null && finalStudent.linkedUser),
            "Orphaned Student.linkedUser pointing to a non-existent User must NEVER occur"
        );
    });

    test.after(async () => {
        try {
            if (databaseConnected) {
                await endActiveSessions();
                await cleanupTestRecords();
            }
        } finally {
            stopAuditTracking();
            if (databaseConnected) {
                await mongoose.disconnect();
            }
        }
    });
}

