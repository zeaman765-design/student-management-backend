// Student identity verification integration tests are opt-in only. The guard
// must execute before dotenv or any model/database helper is loaded when the flag
// is absent. The helper strictly requires the approved test URI/host and an empty
// disposable database on a replica-set cluster.
const { test } = require("node:test");

const OPT_IN_ENV = "ASTU_RUN_STUDENT_VERIFICATION_INTEGRATION";

if (process.env[OPT_IN_ENV] === "1") {
    runIntegrationTests();
} else {
    test("student verification integration tests require explicit opt-in", {
        skip: `Set ${OPT_IN_ENV}=1 or use the dedicated runner.`
    }, () => { });
}

function runIntegrationTests() {
    require("dotenv").config();
    const assert = require("node:assert/strict");

    const Student = require("../models/student");
    const StudentVerification = require("../models/StudentVerification");
    const User = require("../models/User");
    const Role = require("../models/Role");
    const UserRole = require("../models/UserRole");
    const AuditLog = require("../models/AuditLog");
    const { createStudentVerificationService } = require("../services/studentVerificationService");
    const defaultCrypto = require("../services/studentVerificationCrypto");
    const { createEmailDeliveryService } = require("../services/emailDeliveryService");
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
    let originalStartSession;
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

    const trackOperation = (operation) => {
        activeOperations.add(operation);
        const clear = () => activeOperations.delete(operation);
        operation.then(clear, clear);
        return operation;
    };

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

    const createDeclaredTestIndexes = async (Model) => {
        for (const [keys, options] of Model.schema.indexes()) {
            const name = options.name || Object.entries(keys).map(([field, direction]) => `${field}_${direction}`).join("_");
            const createOptions = Object.fromEntries(Object.entries(options)
                .filter(([option]) => !["_autoIndex", "background"].includes(option)));
            await Model.collection.createIndex(keys, { ...createOptions, name });
        }
    };

    const createMockEmailTransport = () => {
        const dispatched = [];
        return {
            dispatched,
            sendVerificationEmail: async (params) => {
                dispatched.push(params);
                return { delivered: true, messageId: `msg-${Date.now()}` };
            }
        };
    };

    const createTestUser = async ({ name, email, role = "user" } = {}) => {
        const user = await User.create({
            name,
            email: email.toLowerCase().trim(),
            password: "TestPassword123!Safe",
            role
        });
        trackTestRecord(User, user._id);
        return user;
    };

    const createTestAdminActor = async ({ name = "Admin User", email = "admin@astu.edu.et" } = {}) => {
        const actor = await createTestUser({ name, email, role: "user" });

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

    const createTestStudent = async ({ name = "Test Student", department = "Software Engineering", year = 3 } = {}) => {
        const student = await Student.create({
            name,
            age: 21,
            department,
            year
        });
        trackTestRecord(Student, student._id);
        return student;
    };

    const buildTestVerificationService = ({
        mockTransport,
        isAuthorizedIssuer = async () => true,
        auditModel = AuditLog
    } = {}) => {
        const emailService = createEmailDeliveryService({ transport: mockTransport });
        const service = createStudentVerificationService({
            StudentVerificationModel: StudentVerification,
            StudentModel: Student,
            UserModel: User,
            UserRoleModel: UserRole,
            RoleModel: Role,
            AuditLogModel: auditModel,
            emailDeliveryService: emailService,
            cryptoService: defaultCrypto,
            connection: mongoose.connection,
            readiness: () => true, // Explicitly decoupled for isolated domain testing
            isAuthorizedIssuer
        });

        const originalIssue = service.issueVerificationChallenge.bind(service);
        service.issueVerificationChallenge = async (...args) => {
            const result = await originalIssue(...args);
            if (result && result.challengeId) {
                const doc = await StudentVerification.findOne({ challengeId: result.challengeId }).select("_id");
                if (!doc) {
                    throw new Error(
                        `Test harness error: Persisted StudentVerification record not found for issued challengeId "${result.challengeId}"`
                    );
                }
                trackTestRecord(StudentVerification, doc._id);
            }
            return result;
        };

        return service;
    };

    test.before(async () => {
        await withTimeout(connectTestDatabase(), "connectTestDatabase");
        assertSafeConnection();
        databaseConnected = true;

        originalStartSession = mongoose.connection.startSession.bind(mongoose.connection);
        mongoose.connection.startSession = async function trackedStartSession(...args) {
            const session = await originalStartSession(...args);
            return trackSession(session);
        };

        // Create declared schema indexes on disposable test collections
        await createDeclaredTestIndexes(Student);
        await createDeclaredTestIndexes(StudentVerification);
        await createDeclaredTestIndexes(User);
        await createDeclaredTestIndexes(UserRole);
        await createDeclaredTestIndexes(Role);
    });

    test.afterEach(async () => {
        if (!databaseConnected) return;
        await withTimeout(cleanupTestRecords(), "cleanupTestRecords", CLEANUP_TIMEOUT_MS);
    });

    test.after(async () => {
        if (originalStartSession) {
            mongoose.connection.startSession = originalStartSession;
        }
        stopAuditTracking();
        if (databaseConnected) {
            try {
                await withTimeout(cleanupTestRecords(), "cleanupTestRecords", CLEANUP_TIMEOUT_MS);
            } finally {
                databaseConnected = false;
                await mongoose.disconnect();
            }
        }
    });

    // =========================================================================
    // Scenario 1: Successful challenge consumption, student linking, and audit
    // =========================================================================
    test("Scenario 1: Successful challenge consumption, student linking, and audit creation in one transaction", async () => {
        const adminActor = await createTestAdminActor({ name: "Admin One", email: "admin1@astu.edu.et" });
        const intendedUser = await createTestUser({ name: "Student User", email: "student.user@astu.edu.et" });
        const student = await createTestStudent({ name: "Abebe Bikila" });

        const mockTransport = createMockEmailTransport();
        const service = buildTestVerificationService({ mockTransport });

        // 1. Admin issues challenge
        const issueResult = await service.issueVerificationChallenge({
            actorId: adminActor._id,
            studentId: student._id,
            intendedUserId: intendedUser._id
        });

        assert.ok(issueResult.challengeId, "challengeId must be returned");
        assert.ok(issueResult.expiresAt, "expiresAt must be returned");
        assert.equal(mockTransport.dispatched.length, 1, "Verification email must be dispatched");

        const receivedCode = mockTransport.dispatched[0].verificationCode;
        assert.ok(receivedCode, "Dispatched payload must contain the verification code");

        // 2. Student submits verification code
        const verifyResult = await trackOperation(service.verifyStudentChallenge({
            challengeId: issueResult.challengeId,
            code: receivedCode,
            claimantUserId: intendedUser._id
        }));

        assert.equal(verifyResult.verified, true, "Verification must report success");
        assert.equal(String(verifyResult.studentId), String(student._id));
        assert.equal(String(verifyResult.linkedUser), String(intendedUser._id));

        // 3. Assert Student is linked and verification metadata recorded
        const updatedStudent = await Student.findById(student._id);
        assert.ok(updatedStudent, "Student record must exist");
        assert.equal(String(updatedStudent.linkedUser), String(intendedUser._id), "Student must be linked to intended user");
        assert.ok(updatedStudent.identityVerifiedAt instanceof Date, "identityVerifiedAt must be a Date");
        assert.equal(String(updatedStudent.identityVerifiedBy), String(adminActor._id), "identityVerifiedBy must be the issuing admin");

        // 4. Assert StudentVerification is marked consumed
        const updatedChallenge = await StudentVerification.findOne({ student: student._id });
        assert.ok(updatedChallenge, "Challenge record must exist");
        assert.ok(updatedChallenge.consumedAt instanceof Date, "consumedAt must be recorded");
        assert.equal(updatedChallenge.failedAttempts, 0, "failedAttempts must remain 0 on success");

        // 5. Assert AuditLog event was committed in the same transaction
        const auditEvent = await AuditLog.findOne({
            targetType: "Student",
            targetId: student._id,
            action: "student.verify"
        });
        assert.ok(auditEvent, "Audit log event must be persisted");
        assert.equal(auditEvent.outcome, "success");
        assert.equal(auditEvent.reason, "staff_verified");
        assert.equal(String(auditEvent.actor), String(adminActor._id));
    });

    // =========================================================================
    // Scenario 2: Audit-write failure rolls back consumption and linking
    // =========================================================================
    test("Scenario 2: Audit-write failure rolls back both challenge consumption and student linking", async () => {
        const adminActor = await createTestAdminActor({ name: "Admin Two", email: "admin2@astu.edu.et" });
        const intendedUser = await createTestUser({ name: "Student Two", email: "student2@astu.edu.et" });
        const student = await createTestStudent({ name: "Derartu Tulu" });

        const mockTransport = createMockEmailTransport();

        // Faulty audit model that fails within transaction
        const faultyAuditModel = {
            create: async () => {
                throw new Error("Injected audit persistence write failure");
            }
        };

        const service = buildTestVerificationService({ mockTransport, auditModel: faultyAuditModel });

        const issueResult = await service.issueVerificationChallenge({
            actorId: adminActor._id,
            studentId: student._id,
            intendedUserId: intendedUser._id
        });

        const receivedCode = mockTransport.dispatched[0].verificationCode;

        // Verification must abort and throw
        await assert.rejects(
            async () => {
                await trackOperation(service.verifyStudentChallenge({
                    challengeId: issueResult.challengeId,
                    code: receivedCode,
                    claimantUserId: intendedUser._id
                }));
            },
            (error) => {
                assert.ok(error, "An error must be thrown on audit failure");
                return true;
            }
        );

        // Assert Student record was rolled back (remains completely unlinked)
        const unlinkedStudent = await Student.findById(student._id);
        assert.equal(unlinkedStudent.linkedUser, undefined, "linkedUser must remain undefined after rollback");
        assert.equal(unlinkedStudent.identityVerifiedAt, undefined, "identityVerifiedAt must remain undefined after rollback");
        assert.equal(unlinkedStudent.identityVerifiedBy, undefined, "identityVerifiedBy must remain undefined after rollback");

        // Assert Challenge record was rolled back (remains unconsumed)
        const unconsumedChallenge = await StudentVerification.findOne({ student: student._id });
        assert.equal(unconsumedChallenge.consumedAt, undefined, "consumedAt must remain undefined after rollback");

        // Assert no audit log was created
        const auditCount = await AuditLog.countDocuments({ targetId: student._id });
        assert.equal(auditCount, 0, "No audit log must be persisted on rollback");
    });

    // =========================================================================
    // Scenario 3: Concurrent verification attempts cannot double-consume
    // =========================================================================
    test("Scenario 3: Concurrent verification attempts cannot consume the same challenge twice", async () => {
        const adminActor = await createTestAdminActor({ name: "Admin Three", email: "admin3@astu.edu.et" });
        const intendedUser = await createTestUser({ name: "Student Three", email: "student3@astu.edu.et" });
        const student = await createTestStudent({ name: "Kenenisa Bekele" });

        const mockTransport = createMockEmailTransport();
        const service = buildTestVerificationService({ mockTransport });

        const issueResult = await service.issueVerificationChallenge({
            actorId: adminActor._id,
            studentId: student._id,
            intendedUserId: intendedUser._id
        });

        const receivedCode = mockTransport.dispatched[0].verificationCode;

        // Dispatch two concurrent verification calls racing on the same challenge
        const results = await startTogether([
            () => trackOperation(service.verifyStudentChallenge({
                challengeId: issueResult.challengeId,
                code: receivedCode,
                claimantUserId: intendedUser._id
            })),
            () => trackOperation(service.verifyStudentChallenge({
                challengeId: issueResult.challengeId,
                code: receivedCode,
                claimantUserId: intendedUser._id
            }))
        ]);

        const fulfilled = results.filter((r) => r.status === "fulfilled");
        const rejected = results.filter((r) => r.status === "rejected");

        assert.equal(fulfilled.length, 1, "Exactly one concurrent attempt must succeed");
        assert.equal(rejected.length, 1, "Exactly one concurrent attempt must be rejected");
        assert.equal(rejected[0].reason.statusCode, 409, "Rejected attempt must return HTTP 409");
        assert.ok(
            ["CHALLENGE_ALREADY_CONSUMED", "TRANSACTION_CONFLICT_RETRY"].includes(rejected[0].reason.code),
            `Rejection code must indicate consumed challenge or transaction conflict, got ${rejected[0].reason.code}`
        );

        // If the losing concurrent call hit a write conflict, confirm that retrying yields CHALLENGE_ALREADY_CONSUMED
        if (rejected[0].reason.code === "TRANSACTION_CONFLICT_RETRY") {
            await assert.rejects(
                async () => {
                    await trackOperation(service.verifyStudentChallenge({
                        challengeId: issueResult.challengeId,
                        code: receivedCode,
                        claimantUserId: intendedUser._id
                    }));
                },
                (error) => {
                    assert.equal(error.statusCode, 409, "Subsequent attempt must return HTTP 409");
                    assert.equal(error.code, "CHALLENGE_ALREADY_CONSUMED", "Subsequent attempt must cite consumed challenge");
                    return true;
                }
            );
        }

        // Assert DB state is cleanly linked exactly once
        const verifiedStudent = await Student.findById(student._id);
        assert.equal(String(verifiedStudent.linkedUser), String(intendedUser._id));

        const auditLogs = await AuditLog.find({ targetId: student._id, action: "student.verify" });
        assert.equal(auditLogs.length, 1, "Exactly one audit event must be committed");
    });

    // =========================================================================
    // Scenario 4: Concurrent incorrect-code attempts enforce limit and cooldown
    // =========================================================================
    test("Scenario 4: Concurrent incorrect-code attempts enforce the five-attempt limit and cooldown", async () => {
        const adminActor = await createTestAdminActor({ name: "Admin Four", email: "admin4@astu.edu.et" });
        const intendedUser = await createTestUser({ name: "Student Four", email: "student4@astu.edu.et" });
        const student = await createTestStudent({ name: "Tirunesh Dibaba" });

        const mockTransport = createMockEmailTransport();
        const service = buildTestVerificationService({ mockTransport });

        const issueResult = await service.issueVerificationChallenge({
            actorId: adminActor._id,
            studentId: student._id,
            intendedUserId: intendedUser._id
        });

        let invalidCode = defaultCrypto.generateVerificationCode();
        while (invalidCode === mockTransport.dispatched[0].verificationCode) {
            invalidCode = defaultCrypto.generateVerificationCode();
        }

        // Dispatch 6 parallel incorrect-code attempts to test atomic attempt capping
        const results = await startTogether([
            () => trackOperation(service.verifyStudentChallenge({ challengeId: issueResult.challengeId, code: invalidCode, claimantUserId: intendedUser._id })),
            () => trackOperation(service.verifyStudentChallenge({ challengeId: issueResult.challengeId, code: invalidCode, claimantUserId: intendedUser._id })),
            () => trackOperation(service.verifyStudentChallenge({ challengeId: issueResult.challengeId, code: invalidCode, claimantUserId: intendedUser._id })),
            () => trackOperation(service.verifyStudentChallenge({ challengeId: issueResult.challengeId, code: invalidCode, claimantUserId: intendedUser._id })),
            () => trackOperation(service.verifyStudentChallenge({ challengeId: issueResult.challengeId, code: invalidCode, claimantUserId: intendedUser._id })),
            () => trackOperation(service.verifyStudentChallenge({ challengeId: issueResult.challengeId, code: invalidCode, claimantUserId: intendedUser._id }))
        ]);

        // All 6 attempts must be rejected
        assert.equal(results.every((r) => r.status === "rejected"), true, "All invalid code attempts must be rejected");

        // Assert database state has failedAttempts capped at 5 and cooldown active
        const challengeDoc = await StudentVerification.findOne({ student: student._id });
        assert.ok(challengeDoc, "Challenge document must exist");
        assert.equal(challengeDoc.failedAttempts, 5, "failedAttempts must be capped at 5");
        assert.ok(challengeDoc.cooldownUntil instanceof Date, "cooldownUntil must be set");
        assert.ok(challengeDoc.cooldownUntil.getTime() > Date.now(), "cooldownUntil must be in the future");

        // Assert student was never linked
        const untouchedStudent = await Student.findById(student._id);
        assert.equal(untouchedStudent.linkedUser, undefined, "Student must not be linked after failed attempts");

        // Subsequent attempt during cooldown must fail with 429 COOLDOWN_ACTIVE
        await assert.rejects(
            async () => {
                await trackOperation(service.verifyStudentChallenge({
                    challengeId: issueResult.challengeId,
                    code: invalidCode,
                    claimantUserId: intendedUser._id
                }));
            },
            (error) => {
                assert.equal(error.statusCode, 429);
                assert.equal(error.code, "COOLDOWN_ACTIVE");
                return true;
            }
        );

        // A sixth attempt does not increase failedAttempts beyond five
        const postCooldownDoc = await StudentVerification.findOne({ student: student._id });
        assert.equal(postCooldownDoc.failedAttempts, 5, "A sixth attempt must not increase failedAttempts beyond 5");
    });

    // =========================================================================
    // Scenario 5: Duplicate linkedUser collision handled safely via unique index
    // =========================================================================
    test("Scenario 5: A duplicate linkedUser collision is handled safely when the required unique index exists", async () => {
        const adminActor = await createTestAdminActor({ name: "Admin Five", email: "admin5@astu.edu.et" });
        const sharedUser = await createTestUser({ name: "Shared User", email: "shared.user@astu.edu.et" });

        // Student A is already linked to sharedUser
        const studentA = await Student.create({
            name: "Student Alpha",
            age: 20,
            department: "Electrical",
            year: 2,
            linkedUser: sharedUser._id,
            identityVerifiedAt: new Date(),
            identityVerifiedBy: adminActor._id
        });
        trackTestRecord(Student, studentA._id);

        // Student B is unlinked
        const studentB = await createTestStudent({ name: "Student Beta" });

        const mockTransport = createMockEmailTransport();
        const service = buildTestVerificationService({ mockTransport });

        // In a normal flow, issueVerificationChallenge rejects if user is already linked.
        // Simulate a race where challenge was issued before Student A linked, or direct verification collision:
        const validCode = defaultCrypto.generateVerificationCode();
        const codeDigest = defaultCrypto.digestVerificationCode(validCode);
        const challengeId = "beta-collision-test-uuid";

        const challengeB = await StudentVerification.create({
            student: studentB._id,
            challengeId,
            intendedUser: sharedUser._id,
            codeDigest,
            issuedAt: new Date(),
            expiresAt: new Date(Date.now() + 15 * 60 * 1000),
            failedAttempts: 0,
            issuedBy: adminActor._id
        });
        trackTestRecord(StudentVerification, challengeB._id);

        // Verification of Student B with sharedUser must collide on student_linked_user_unique index
        await assert.rejects(
            async () => {
                await trackOperation(service.verifyStudentChallenge({
                    challengeId,
                    code: validCode,
                    claimantUserId: sharedUser._id
                }));
            },
            (error) => {
                assert.equal(error.statusCode, 409, "Must return HTTP 409 on collision");
                assert.equal(error.code, "USER_ALREADY_LINKED", "Must map duplicate key to USER_ALREADY_LINKED");
                return true;
            }
        );

        // Student B must remain unlinked
        const rolledBackStudentB = await Student.findById(studentB._id);
        assert.equal(rolledBackStudentB.linkedUser, undefined, "Student B must remain unlinked after collision");

        // Challenge B must remain unconsumed (rolled back)
        const unconsumedChallengeB = await StudentVerification.findById(challengeB._id);
        assert.equal(unconsumedChallengeB.consumedAt, undefined, "Challenge B must remain unconsumed");

        // Student A must remain linked to sharedUser undisturbed
        const intactStudentA = await Student.findById(studentA._id);
        assert.equal(String(intactStudentA.linkedUser), String(sharedUser._id));
    });

    // =========================================================================
    // Scenario 6: Challenge cannot be consumed by user other than bound user
    // =========================================================================
    test("Scenario 6: A challenge cannot be consumed by a user other than its bound intended user", async () => {
        const adminActor = await createTestAdminActor({ name: "Admin Six", email: "admin6@astu.edu.et" });
        const userA = await createTestUser({ name: "User A", email: "user.a@astu.edu.et" });
        const userB = await createTestUser({ name: "User B", email: "user.b@astu.edu.et" });
        const student = await createTestStudent({ name: "Haile Gebrselassie" });

        const mockTransport = createMockEmailTransport();
        const service = buildTestVerificationService({ mockTransport });

        // Challenge is bound to userA
        const issueResult = await service.issueVerificationChallenge({
            actorId: adminActor._id,
            studentId: student._id,
            intendedUserId: userA._id
        });

        const correctCode = mockTransport.dispatched[0].verificationCode;

        // User B attempts to consume User A's challenge with the correct code
        await assert.rejects(
            async () => {
                await trackOperation(service.verifyStudentChallenge({
                    challengeId: issueResult.challengeId,
                    code: correctCode,
                    claimantUserId: userB._id
                }));
            },
            (error) => {
                assert.equal(error.statusCode, 403, "Must return HTTP 403 on claimant mismatch");
                assert.equal(error.code, "CLAIMANT_MISMATCH", "Must throw CLAIMANT_MISMATCH code");
                assert.match(error.message, /bound to another user account/i);
                return true;
            }
        );

        // Student must remain unlinked
        const untouchedStudent = await Student.findById(student._id);
        assert.equal(untouchedStudent.linkedUser, undefined, "Student must remain unlinked");

        // Challenge must remain unconsumed and failedAttempts must NOT be penalized
        const challengeDoc = await StudentVerification.findOne({ student: student._id });
        assert.equal(challengeDoc.consumedAt, undefined, "Challenge must remain unconsumed");
        assert.equal(challengeDoc.failedAttempts, 0, "failedAttempts must not be penalized on claimant mismatch");

        // User A can still consume their challenge afterward
        const legitimateResult = await trackOperation(service.verifyStudentChallenge({
            challengeId: issueResult.challengeId,
            code: correctCode,
            claimantUserId: userA._id
        }));

        assert.equal(legitimateResult.verified, true, "Intended user must be able to consume challenge");
    });
}
