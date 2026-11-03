"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const mongoose = require("mongoose");
const {
    createStudentVerificationService,
    CHALLENGE_EXPIRY_MS,
    COOLDOWN_DURATION_MS,
    MAX_FAILED_ATTEMPTS
} = require("../services/studentVerificationService");
const {
    EmailTransportUnavailableError,
    EmailDeliveryError
} = require("../services/emailDeliveryService");
const {
    generateVerificationCode,
    digestVerificationCode,
    verifyVerificationCode
} = require("../services/studentVerificationCrypto");

const objectId = () => new mongoose.Types.ObjectId();

const query = (value) => {
    const result = {
        select() { return result; },
        session() { return result; },
        lean: async () => value,
        then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); }
    };
    return result;
};

const makeHarness = ({
    actor,
    student,
    intendedUser,
    verificationRecord,
    emailResult = { delivered: true, messageId: "msg-123" },
    emailError,
    existingLink,
    readiness = () => true,
    now = () => new Date("2026-10-29T12:00:00Z"),
    transactionRunner,
    userLockFails = false
} = {}) => {
    const state = {
        emailDispatches: [],
        verificationUpserts: [],
        verificationUpdates: [],
        studentUpdates: [],
        auditRecords: [],
        transactionCalls: 0,
        lockCalls: 0,
        lockedId: null,
        lockSession: null
    };

    let currentVerification = verificationRecord ? { ...verificationRecord } : null;
    let currentStudent = student ? { ...student } : null;

    const UserModel = {
        findById: (id) => {
            const sid = String(id);
            if (actor && String(actor._id) === sid) return query(actor);
            if (intendedUser && String(intendedUser._id) === sid) return query(intendedUser);
            return query(null);
        },
        acquireReferenceLock: async (id, session) => {
            state.lockCalls += 1;
            state.lockedId = id;
            state.lockSession = session;
            if (userLockFails) return false;
            return true;
        }
    };

    const UserRoleModel = {
        find: (filter) => {
            if (actor && filter.user && String(filter.user) === String(actor._id)) {
                return query([{ role: new mongoose.Types.ObjectId("652000000000000000000001"), status: "assigned" }]);
            }
            return query([]);
        }
    };

    const RoleModel = {
        findOne: (filter) => {
            if (filter.key === "system_admin") {
                return query({ _id: new mongoose.Types.ObjectId("652000000000000000000001"), key: "system_admin", active: true });
            }
            return query(null);
        }
    };

    const StudentModel = {
        findById: (id) => {
            if (currentStudent && String(currentStudent._id) === String(id)) return query(currentStudent);
            return query(null);
        },
        findOne: (filter) => {
            if (existingLink && filter.linkedUser && String(filter.linkedUser) === String(existingLink.linkedUser)) {
                return query(existingLink);
            }
            return query(null);
        },
        findOneAndUpdate: (filter, update) => {
            state.studentUpdates.push({ filter, update });
            if (!currentStudent || String(filter._id) !== String(currentStudent._id)) {
                return query(null);
            }
            if (filter.$or) {
                const isLinked = Boolean(currentStudent.linkedUser);
                if (isLinked) return query(null);
            }
            if (update.$set) {
                Object.assign(currentStudent, update.$set);
            }
            return query(currentStudent);
        }
    };

    const StudentVerificationModel = {
        findById: (id) => {
            if (currentVerification && String(currentVerification._id) === String(id)) {
                return query(currentVerification);
            }
            return query(null);
        },
        findOne: (filter) => {
            if (currentVerification) {
                if (filter.student && String(filter.student) === String(currentVerification.student)) {
                    return query(currentVerification);
                }
                if (filter.challengeId && filter.challengeId === currentVerification.challengeId) {
                    return query(currentVerification);
                }
            }
            return query(null);
        },
        findOneAndUpdate: (filter, update, options) => {
            state.verificationUpserts.push({ filter, update, options });
            if (state.dbPersistenceError) {
                throw state.dbPersistenceError;
            }
            if (!currentVerification && !options?.upsert) {
                return query(null);
            }
            if (currentVerification && filter._id && String(filter._id) !== String(currentVerification._id)) {
                return query(null);
            }
            if (filter["consumedAt"] && filter["consumedAt"].$exists === false && currentVerification?.consumedAt) {
                return query(null);
            }
            if (filter.failedAttempts && filter.failedAttempts.$lt !== undefined) {
                if ((currentVerification?.failedAttempts || 0) >= filter.failedAttempts.$lt) {
                    return query(null);
                }
            }
            if (!currentVerification) currentVerification = {};
            if (update.$inc) {
                for (const [k, v] of Object.entries(update.$inc)) {
                    currentVerification[k] = (currentVerification[k] || 0) + v;
                }
            }
            if (update.$set) {
                currentVerification = {
                    ...currentVerification,
                    ...update.$set
                };
            }
            if (update.$unset) {
                for (const key of Object.keys(update.$unset)) {
                    delete currentVerification[key];
                }
            }
            return query(currentVerification);
        },
        updateOne: (filter, update) => {
            state.verificationUpdates.push({ filter, update });
            if (currentVerification && String(filter._id) === String(currentVerification._id)) {
                if (update.$set) Object.assign(currentVerification, update.$set);
            }
            return Promise.resolve({ acknowledged: true, modifiedCount: 1 });
        }
    };

    const AuditLogModel = {
        create: async (records) => {
            state.auditRecords.push(...records);
            return records;
        }
    };

    const emailDeliveryService = {
        sendStudentVerificationEmail: async (envelope) => {
            state.emailDispatches.push(envelope);
            if (emailError) throw emailError;
            return emailResult;
        }
    };

    const defaultTxRunner = async ({ mutate, auditEvent }) => {
        state.transactionCalls += 1;
        const fakeSession = {};
        const result = await mutate(fakeSession);
        const event = typeof auditEvent === "function" ? await auditEvent(result) : auditEvent;
        await AuditLogModel.create([event]);
        return result;
    };

    const service = createStudentVerificationService({
        StudentVerificationModel,
        StudentModel,
        UserModel,
        UserRoleModel,
        RoleModel,
        AuditLogModel,
        emailDeliveryService,
        cryptoService: {
            generateVerificationCode,
            digestVerificationCode,
            verifyVerificationCode
        },
        transactionRunner: transactionRunner || defaultTxRunner,
        readiness,
        now
    });

    return {
        service,
        state,
        getCurrentVerification: () => currentVerification,
        getCurrentStudent: () => currentStudent
    };
};

const expectRejection = async (operation, statusCode, code, messagePattern) => {
    await assert.rejects(operation, (error) => {
        assert.equal(error.statusCode, statusCode, `Expected status ${statusCode}, got ${error.statusCode} (${error.message})`);
        if (code) {
            assert.equal(error.code, code, `Expected code ${code}, got ${error.code}`);
        }
        if (messagePattern) {
            assert.match(error.message, messagePattern);
        }
        return true;
    });
};

test("verify test environment is database-free", () => {
    assert.equal(mongoose.connection.readyState, 0, "Test suite must not connect to MongoDB");
});

test("service readiness gate blocks operations when unready", async () => {
    const harness = makeHarness({ readiness: () => false });

    await expectRejection(
        harness.service.issueVerificationChallenge({
            actorId: objectId(),
            studentId: objectId(),
            intendedUserId: objectId()
        }),
        503,
        "SERVICE_UNAVAILABLE"
    );

    await expectRejection(
        harness.service.verifyStudentChallenge({
            challengeId: "challenge-123",
            code: "a".repeat(43),
            claimantUserId: objectId()
        }),
        503,
        "SERVICE_UNAVAILABLE"
    );
});

test("challenge issuance validates input IDs strictly", async () => {
    const harness = makeHarness();

    await expectRejection(
        harness.service.issueVerificationChallenge({
            actorId: "invalid-id",
            studentId: objectId(),
            intendedUserId: objectId()
        }),
        400,
        "INVALID_ACTOR_ID"
    );

    await expectRejection(
        harness.service.issueVerificationChallenge({
            actorId: objectId(),
            studentId: "invalid-id",
            intendedUserId: objectId()
        }),
        400,
        "INVALID_STUDENT_ID"
    );

    await expectRejection(
        harness.service.issueVerificationChallenge({
            actorId: objectId(),
            studentId: objectId(),
            intendedUserId: "invalid-id"
        }),
        400,
        "INVALID_USER_ID"
    );
});

test("unauthorized or disabled actor cannot issue challenges", async () => {
    const disabledActor = { _id: objectId(), disabledAt: new Date() };
    const harnessDisabled = makeHarness({ actor: disabledActor });

    await expectRejection(
        harnessDisabled.service.issueVerificationChallenge({
            actorId: disabledActor._id,
            studentId: objectId(),
            intendedUserId: objectId()
        }),
        403,
        "ACTOR_DISABLED"
    );

    const nonExistentActorId = objectId();
    const harnessNotFound = makeHarness();

    await expectRejection(
        harnessNotFound.service.issueVerificationChallenge({
            actorId: nonExistentActorId,
            studentId: objectId(),
            intendedUserId: objectId()
        }),
        401,
        "ACTOR_NOT_FOUND"
    );
});

test("issuance fails if target student does not exist or is already verified", async () => {
    const actor = { _id: objectId() };
    const intendedUser = { _id: objectId(), email: "student@astu.edu.et" };
    const missingStudentId = objectId();

    const harnessMissing = makeHarness({ actor, intendedUser });
    await expectRejection(
        harnessMissing.service.issueVerificationChallenge({
            actorId: actor._id,
            studentId: missingStudentId,
            intendedUserId: intendedUser._id
        }),
        404,
        "STUDENT_NOT_FOUND"
    );

    const verifiedStudent = {
        _id: objectId(),
        name: "Abebe Kebede",
        linkedUser: objectId(),
        identityVerifiedAt: new Date(),
        identityVerifiedBy: actor._id
    };
    const harnessVerified = makeHarness({ actor, intendedUser, student: verifiedStudent });
    await expectRejection(
        harnessVerified.service.issueVerificationChallenge({
            actorId: actor._id,
            studentId: verifiedStudent._id,
            intendedUserId: intendedUser._id
        }),
        409,
        "STUDENT_ALREADY_VERIFIED"
    );
});

test("issuance fails if intended user is disabled, missing email, or linked to another student", async () => {
    const actor = { _id: objectId() };
    const student = { _id: objectId(), name: "Aster Aweke" };

    const disabledUser = { _id: objectId(), email: "aster@astu.edu.et", disabledAt: new Date() };
    const harnessDisabled = makeHarness({ actor, student, intendedUser: disabledUser });
    await expectRejection(
        harnessDisabled.service.issueVerificationChallenge({
            actorId: actor._id,
            studentId: student._id,
            intendedUserId: disabledUser._id
        }),
        409,
        "USER_DISABLED"
    );

    const noEmailUser = { _id: objectId(), email: "" };
    const harnessNoEmail = makeHarness({ actor, student, intendedUser: noEmailUser });
    await expectRejection(
        harnessNoEmail.service.issueVerificationChallenge({
            actorId: actor._id,
            studentId: student._id,
            intendedUserId: noEmailUser._id
        }),
        400,
        "USER_EMAIL_MISSING"
    );

    const userWithExistingLink = { _id: objectId(), email: "linked@astu.edu.et" };
    const harnessLinked = makeHarness({
        actor,
        student,
        intendedUser: userWithExistingLink,
        existingLink: { _id: objectId(), linkedUser: userWithExistingLink._id }
    });
    await expectRejection(
        harnessLinked.service.issueVerificationChallenge({
            actorId: actor._id,
            studentId: student._id,
            intendedUserId: userWithExistingLink._id
        }),
        409,
        "USER_ALREADY_LINKED"
    );
});

test("issuance is blocked with HTTP 429 during active cooldown", async () => {
    const actor = { _id: objectId() };
    const student = { _id: objectId(), name: "Chala Gemeda" };
    const intendedUser = { _id: objectId(), email: "chala@astu.edu.et" };
    const currentTime = new Date("2026-10-29T12:00:00Z");
    const activeCooldown = new Date(currentTime.getTime() + 20 * 60 * 1000); // 20 min remaining

    const harness = makeHarness({
        actor,
        student,
        intendedUser,
        verificationRecord: {
            student: student._id,
            cooldownUntil: activeCooldown,
            failedAttempts: 5
        },
        now: () => currentTime
    });

    await expectRejection(
        harness.service.issueVerificationChallenge({
            actorId: actor._id,
            studentId: student._id,
            intendedUserId: intendedUser._id
        }),
        429,
        "COOLDOWN_ACTIVE",
        /Cannot issue a new verification challenge while cooldown is active\. Cooldown expires in 20 minute\(s\)\./
    );

    assert.equal(harness.state.emailDispatches.length, 0, "Email must not be dispatched during cooldown");
    assert.equal(harness.state.verificationUpserts.length, 0, "No challenge upsert during cooldown");
});

test("email delivery failure aborts challenge creation and leaves no pending record", async () => {
    const actor = { _id: objectId() };
    const student = { _id: objectId(), name: "Dawit Tsige" };
    const intendedUser = { _id: objectId(), email: "dawit@astu.edu.et" };

    const transportError = new EmailTransportUnavailableError();
    const harness = makeHarness({
        actor,
        student,
        intendedUser,
        emailError: transportError
    });

    await assert.rejects(
        harness.service.issueVerificationChallenge({
            actorId: actor._id,
            studentId: student._id,
            intendedUserId: intendedUser._id
        }),
        (err) => err instanceof EmailTransportUnavailableError
    );

    assert.equal(harness.state.verificationUpserts.length, 0, "No challenge upsert when email delivery fails");
});

test("successful issuance dispatches code out-of-band and never returns raw secret", async () => {
    const actor = { _id: objectId() };
    const student = { _id: objectId(), name: "Elsabet Desta", studentNumber: "ASTU/2026/001" };
    const intendedUser = { _id: objectId(), email: "elsabet@astu.edu.et" };
    const currentTime = new Date("2026-10-29T12:00:00Z");

    const harness = makeHarness({
        actor,
        student,
        intendedUser,
        now: () => currentTime
    });

    const response = await harness.service.issueVerificationChallenge({
        actorId: actor._id,
        studentId: student._id,
        intendedUserId: intendedUser._id
    });

    assert.ok(response.challengeId, "Response must include challengeId");
    assert.equal(response.expiresAt.getTime(), currentTime.getTime() + CHALLENGE_EXPIRY_MS);
    assert.equal(response.code, undefined, "Raw code must NEVER be returned in response");
    assert.equal(response.verificationCode, undefined);

    assert.equal(harness.state.emailDispatches.length, 1);
    const dispatch = harness.state.emailDispatches[0];
    assert.equal(dispatch.to, "elsabet@astu.edu.et");
    assert.equal(dispatch.studentName, "Elsabet Desta");
    assert.equal(dispatch.studentNumber, "ASTU/2026/001");
    assert.match(dispatch.verificationCode, /^[A-Za-z0-9_-]{43}$/);

    const saved = harness.getCurrentVerification();
    assert.equal(String(saved.student), String(student._id));
    assert.equal(String(saved.intendedUser), String(intendedUser._id));
    assert.equal(saved.failedAttempts, 0);
    assert.equal(saved.cooldownUntil, undefined);
    assert.ok(saved.codeDigest, "Digest must be saved");
    assert.notEqual(saved.codeDigest, dispatch.verificationCode, "Digest must be hashed, not plaintext");
});

test("reissuance after cooldown expiry resets failed attempts and replaces challengeId", async () => {
    const actor = { _id: objectId() };
    const student = { _id: objectId(), name: "Fikru Maru" };
    const intendedUser = { _id: objectId(), email: "fikru@astu.edu.et" };
    const currentTime = new Date("2026-10-29T12:00:00Z");
    const expiredCooldown = new Date("2026-10-29T11:00:00Z");

    const harness = makeHarness({
        actor,
        student,
        intendedUser,
        verificationRecord: {
            student: student._id,
            challengeId: "old-challenge-id",
            cooldownUntil: expiredCooldown,
            failedAttempts: 5
        },
        now: () => currentTime
    });

    const response = await harness.service.issueVerificationChallenge({
        actorId: actor._id,
        studentId: student._id,
        intendedUserId: intendedUser._id
    });

    assert.notEqual(response.challengeId, "old-challenge-id", "ChallengeId must be replaced");
    const saved = harness.getCurrentVerification();
    assert.equal(saved.failedAttempts, 0, "Failed attempts must be reset to 0");
    assert.equal(saved.cooldownUntil, undefined, "Cooldown must be cleared");
});

test("verify challenge rejects invalid inputs or non-existent challenge", async () => {
    const harness = makeHarness();

    await expectRejection(
        harness.service.verifyStudentChallenge({
            challengeId: "",
            code: "a".repeat(43),
            claimantUserId: objectId()
        }),
        400,
        "INVALID_CHALLENGE_ID"
    );

    await expectRejection(
        harness.service.verifyStudentChallenge({
            challengeId: "challenge-123",
            code: "short-code",
            claimantUserId: objectId()
        }),
        400,
        "INVALID_VERIFICATION_CODE"
    );

    await expectRejection(
        harness.service.verifyStudentChallenge({
            challengeId: "unknown-challenge",
            code: "a".repeat(43),
            claimantUserId: objectId()
        }),
        404,
        "CHALLENGE_NOT_FOUND"
    );
});

test("verify challenge rejects expired challenges with HTTP 410", async () => {
    const claimantUser = { _id: objectId() };
    const currentTime = new Date("2026-10-29T12:00:00Z");
    const expiredTime = new Date("2026-10-29T11:59:00Z");

    const code = generateVerificationCode();
    const digest = digestVerificationCode(code);

    const harness = makeHarness({
        intendedUser: claimantUser,
        verificationRecord: {
            _id: objectId(),
            challengeId: "expired-challenge",
            intendedUser: claimantUser._id,
            codeDigest: digest,
            expiresAt: expiredTime,
            failedAttempts: 0
        },
        now: () => currentTime
    });

    await expectRejection(
        harness.service.verifyStudentChallenge({
            challengeId: "expired-challenge",
            code,
            claimantUserId: claimantUser._id
        }),
        410,
        "CHALLENGE_EXPIRED"
    );
});

test("verify challenge rejects claimant mismatch with HTTP 403", async () => {
    const legitimateUser = { _id: objectId() };
    const imposterUser = { _id: objectId() };
    const currentTime = new Date("2026-10-29T12:00:00Z");
    const futureExpiry = new Date(currentTime.getTime() + 10 * 60 * 1000);

    const code = generateVerificationCode();
    const digest = digestVerificationCode(code);

    const harness = makeHarness({
        intendedUser: legitimateUser,
        verificationRecord: {
            _id: objectId(),
            challengeId: "challenge-bound",
            intendedUser: legitimateUser._id,
            codeDigest: digest,
            expiresAt: futureExpiry,
            failedAttempts: 0
        },
        now: () => currentTime
    });

    await expectRejection(
        harness.service.verifyStudentChallenge({
            challengeId: "challenge-bound",
            code,
            claimantUserId: imposterUser._id
        }),
        403,
        "CLAIMANT_MISMATCH",
        /bound to another user account/
    );
});

test("verify challenge rejects during active cooldown with HTTP 429", async () => {
    const claimantUser = { _id: objectId() };
    const currentTime = new Date("2026-10-29T12:00:00Z");
    const activeCooldown = new Date(currentTime.getTime() + 15 * 60 * 1000);

    const code = generateVerificationCode();
    const digest = digestVerificationCode(code);

    const harness = makeHarness({
        intendedUser: claimantUser,
        verificationRecord: {
            _id: objectId(),
            challengeId: "challenge-in-cooldown",
            intendedUser: claimantUser._id,
            codeDigest: digest,
            expiresAt: new Date(currentTime.getTime() + 10 * 60 * 1000),
            cooldownUntil: activeCooldown,
            failedAttempts: 5
        },
        now: () => currentTime
    });

    await expectRejection(
        harness.service.verifyStudentChallenge({
            challengeId: "challenge-in-cooldown",
            code,
            claimantUserId: claimantUser._id
        }),
        429,
        "COOLDOWN_ACTIVE",
        /Verification is locked\. Please try again in 15 minute\(s\)\./
    );
});

test("incorrect code increments failedAttempts and triggers 30-minute cooldown on 5th failure", async () => {
    const claimantUser = { _id: objectId() };
    const currentTime = new Date("2026-10-29T12:00:00Z");
    const correctCode = generateVerificationCode();
    const wrongCode = generateVerificationCode();
    const digest = digestVerificationCode(correctCode);

    const harness = makeHarness({
        intendedUser: claimantUser,
        verificationRecord: {
            _id: objectId(),
            challengeId: "fail-challenge",
            intendedUser: claimantUser._id,
            codeDigest: digest,
            expiresAt: new Date(currentTime.getTime() + 10 * 60 * 1000),
            failedAttempts: 3
        },
        now: () => currentTime
    });

    // 4th failure
    await expectRejection(
        harness.service.verifyStudentChallenge({
            challengeId: "fail-challenge",
            code: wrongCode,
            claimantUserId: claimantUser._id
        }),
        400,
        "INCORRECT_CODE",
        /1 attempt\(s\) remaining/
    );

    assert.equal(harness.getCurrentVerification().failedAttempts, 4);

    // 5th failure -> triggers cooldown
    await expectRejection(
        harness.service.verifyStudentChallenge({
            challengeId: "fail-challenge",
            code: wrongCode,
            claimantUserId: claimantUser._id
        }),
        429,
        "MAX_ATTEMPTS_EXCEEDED",
        /Maximum attempts reached\. Verification locked for 30 minutes\./
    );

    const after5th = harness.getCurrentVerification();
    assert.equal(after5th.failedAttempts, 5);
    assert.equal(after5th.cooldownUntil.getTime(), currentTime.getTime() + COOLDOWN_DURATION_MS);
});

test("successful verification atomically consumes challenge, links student, and records audit", async () => {
    const claimantUser = { _id: objectId() };
    const adminUser = { _id: objectId() };
    const student = { _id: objectId(), name: "Genet Bekele" };
    const currentTime = new Date("2026-10-29T12:00:00Z");

    const code = generateVerificationCode();
    const digest = digestVerificationCode(code);

    const harness = makeHarness({
        student,
        intendedUser: claimantUser,
        verificationRecord: {
            _id: objectId(),
            student: student._id,
            challengeId: "valid-challenge",
            intendedUser: claimantUser._id,
            codeDigest: digest,
            issuedBy: adminUser._id,
            expiresAt: new Date(currentTime.getTime() + 10 * 60 * 1000),
            failedAttempts: 0
        },
        now: () => currentTime
    });

    const result = await harness.service.verifyStudentChallenge({
        challengeId: "valid-challenge",
        code,
        claimantUserId: claimantUser._id
    });

    assert.equal(result.verified, true);
    assert.equal(result.studentId, String(student._id));
    assert.equal(result.linkedUser, String(claimantUser._id));
    assert.equal(result.verifiedAt.getTime(), currentTime.getTime());

    // Verify atomic student updates
    const updatedStudent = harness.getCurrentStudent();
    assert.equal(String(updatedStudent.linkedUser), String(claimantUser._id));
    assert.equal(updatedStudent.identityVerifiedAt.getTime(), currentTime.getTime());
    assert.equal(String(updatedStudent.identityVerifiedBy), String(adminUser._id));

    // Verify challenge consumed
    const updatedVerification = harness.getCurrentVerification();
    assert.equal(updatedVerification.consumedAt.getTime(), currentTime.getTime());

    // Verify audit record created
    assert.equal(harness.state.auditRecords.length, 1);
    const audit = harness.state.auditRecords[0];
    assert.equal(audit.action, "student.verify");
    assert.equal(audit.targetType, "Student");
    assert.equal(String(audit.targetId), String(student._id));
    assert.equal(String(audit.actor), String(adminUser._id));
    assert.equal(audit.outcome, "success");
    assert.equal(audit.reason, "staff_verified");
});

test("repeated or concurrent consumption is rejected with HTTP 409", async () => {
    const claimantUser = { _id: objectId() };
    const currentTime = new Date("2026-10-29T12:00:00Z");

    const code = generateVerificationCode();
    const digest = digestVerificationCode(code);

    const harness = makeHarness({
        intendedUser: claimantUser,
        verificationRecord: {
            _id: objectId(),
            challengeId: "already-consumed",
            intendedUser: claimantUser._id,
            codeDigest: digest,
            consumedAt: new Date("2026-10-29T11:55:00Z"),
            expiresAt: new Date(currentTime.getTime() + 10 * 60 * 1000)
        },
        now: () => currentTime
    });

    await expectRejection(
        harness.service.verifyStudentChallenge({
            challengeId: "already-consumed",
            code,
            claimantUserId: claimantUser._id
        }),
        409,
        "CHALLENGE_ALREADY_CONSUMED",
        /already been used/
    );
});

test("audit failure aborts verification transaction", async () => {
    const claimantUser = { _id: objectId() };
    const student = { _id: objectId(), name: "Hanna Girma" };
    const currentTime = new Date("2026-10-29T12:00:00Z");

    const code = generateVerificationCode();
    const digest = digestVerificationCode(code);

    const auditFailure = new Error("Audit log database unavailable");
    const failingTxRunner = async ({ mutate }) => {
        await mutate({});
        throw auditFailure; // Audit fails after mutation
    };

    const harness = makeHarness({
        student,
        intendedUser: claimantUser,
        verificationRecord: {
            _id: objectId(),
            student: student._id,
            challengeId: "audit-fail-challenge",
            intendedUser: claimantUser._id,
            codeDigest: digest,
            issuedBy: objectId(),
            expiresAt: new Date(currentTime.getTime() + 10 * 60 * 1000),
            failedAttempts: 0
        },
        now: () => currentTime,
        transactionRunner: failingTxRunner
    });

    await assert.rejects(
        harness.service.verifyStudentChallenge({
            challengeId: "audit-fail-challenge",
            code,
            claimantUserId: claimantUser._id
        }),
        (err) => err.statusCode === 503 && err.code === "VERIFICATION_SERVICE_UNAVAILABLE"
    );
});

test("database persistence failure after email dispatch fails closed with HTTP 503 PERSISTENCE_FAILED", async () => {
    const actor = { _id: objectId() };
    const student = { _id: objectId(), name: "Ibrahim Ali" };
    const intendedUser = { _id: objectId(), email: "ibrahim@astu.edu.et" };
    const currentTime = new Date("2026-10-29T12:00:00Z");

    const harness = makeHarness({
        actor,
        student,
        intendedUser,
        now: () => currentTime
    });

    harness.state.dbPersistenceError = new Error("Database connection dropped during write");

    await expectRejection(
        harness.service.issueVerificationChallenge({
            actorId: actor._id,
            studentId: student._id,
            intendedUserId: intendedUser._id
        }),
        503,
        "PERSISTENCE_FAILED",
        /could not be recorded after dispatch/
    );

    // Email was dispatched (dual-write reality), but caller receives fail-closed 503
    assert.equal(harness.state.emailDispatches.length, 1);
});

test("atomic failedAttempts increment blocks race conditions and enforces 5-attempt limit", async () => {
    const claimantUser = { _id: objectId() };
    const currentTime = new Date("2026-10-29T12:00:00Z");
    const correctCode = generateVerificationCode();
    const wrongCode = generateVerificationCode();
    const digest = digestVerificationCode(correctCode);

    const harness = makeHarness({
        intendedUser: claimantUser,
        verificationRecord: {
            _id: objectId(),
            challengeId: "race-challenge",
            intendedUser: claimantUser._id,
            codeDigest: digest,
            expiresAt: new Date(currentTime.getTime() + 10 * 60 * 1000),
            failedAttempts: 4 // Only 1 attempt left before cooldown
        },
        now: () => currentTime
    });

    // 5th attempt arrives and triggers cooldown
    await expectRejection(
        harness.service.verifyStudentChallenge({
            challengeId: "race-challenge",
            code: wrongCode,
            claimantUserId: claimantUser._id
        }),
        429,
        "MAX_ATTEMPTS_EXCEEDED"
    );

    assert.equal(harness.getCurrentVerification().failedAttempts, 5);

    // Subsequent concurrent attempt that arrives when failedAttempts is already 5
    // is immediately blocked by conditional update filter (failedAttempts: { $lt: 5 })
    await expectRejection(
        harness.service.verifyStudentChallenge({
            challengeId: "race-challenge",
            code: wrongCode,
            claimantUserId: claimantUser._id
        }),
        429,
        "COOLDOWN_ACTIVE"
    );
});


test("verification challenge acquires claimant user reference lock in transaction", async () => {
    const claimantUser = { _id: objectId() };
    const adminUser = { _id: objectId() };
    const student = { _id: objectId(), name: "Genet Bekele" };
    const currentTime = new Date("2026-10-29T12:00:00Z");

    const code = generateVerificationCode();
    const digest = digestVerificationCode(code);

    const harness = makeHarness({
        student,
        intendedUser: claimantUser,
        verificationRecord: {
            _id: objectId(),
            student: student._id,
            challengeId: "valid-challenge-lock",
            intendedUser: claimantUser._id,
            codeDigest: digest,
            issuedBy: adminUser._id,
            expiresAt: new Date(currentTime.getTime() + 10 * 60 * 1000),
            failedAttempts: 0
        },
        now: () => currentTime
    });

    const result = await harness.service.verifyStudentChallenge({
        challengeId: "valid-challenge-lock",
        code,
        claimantUserId: claimantUser._id
    });

    assert.equal(result.verified, true);
    assert.equal(harness.state.lockCalls, 1);
    assert.equal(String(harness.state.lockedId), String(claimantUser._id));
    assert.ok(harness.state.lockSession !== null);
});

test("verification challenge fails with 401 when claimant user reference lock returns false", async () => {
    const claimantUser = { _id: objectId() };
    const adminUser = { _id: objectId() };
    const student = { _id: objectId(), name: "Genet Bekele" };
    const currentTime = new Date("2026-10-29T12:00:00Z");

    const code = generateVerificationCode();
    const digest = digestVerificationCode(code);

    const harness = makeHarness({
        student,
        intendedUser: claimantUser,
        verificationRecord: {
            _id: objectId(),
            student: student._id,
            challengeId: "fail-challenge-lock",
            intendedUser: claimantUser._id,
            codeDigest: digest,
            issuedBy: adminUser._id,
            expiresAt: new Date(currentTime.getTime() + 10 * 60 * 1000),
            failedAttempts: 0
        },
        userLockFails: true,
        now: () => currentTime
    });

    await expectRejection(
        harness.service.verifyStudentChallenge({
            challengeId: "fail-challenge-lock",
            code,
            claimantUserId: claimantUser._id
        }),
        401,
        "CLAIMANT_NOT_FOUND"
    );

    assert.equal(harness.state.lockCalls, 1);
    assert.equal(String(harness.state.lockedId), String(claimantUser._id));
    assert.equal(harness.getCurrentVerification().consumedAt, undefined);
    assert.equal(harness.getCurrentStudent().linkedUser, undefined);
});
