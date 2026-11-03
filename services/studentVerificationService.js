"use strict";

const crypto = require("node:crypto");
const mongoose = require("mongoose");
const StudentVerification = require("../models/StudentVerification");
const Student = require("../models/student");
const User = require("../models/User");
const UserRole = require("../models/UserRole");
const Role = require("../models/Role");
const AuditLog = require("../models/AuditLog");
const defaultCrypto = require("./studentVerificationCrypto");
const defaultEmailService = require("./emailDeliveryService");
const {
    runAuditedTransaction,
    TRANSACTION_OUTCOMES,
    getAuditedTransactionOutcome
} = require("./auditedTransaction");
const { isStudentVerificationReady } = require("./securityReadiness");

const CHALLENGE_EXPIRY_MS = 15 * 60 * 1000; // 15 minutes
const COOLDOWN_DURATION_MS = 30 * 60 * 1000; // 30 minutes
const MAX_FAILED_ATTEMPTS = 5;

const fail = (statusCode, code, message) => Object.assign(new Error(message), {
    statusCode,
    code,
    expose: true
});

const isObjectId = (value) => (typeof value === "string" || value instanceof mongoose.Types.ObjectId) &&
    mongoose.isValidObjectId(value);

const validateId = (value, code, message) => {
    if (!isObjectId(value)) throw fail(400, code, message);
    return value;
};

const toObjectId = (value) => (value instanceof mongoose.Types.ObjectId ? value : new mongoose.Types.ObjectId(String(value)));

const withSession = (query, session) => {
    if (!session || !query || typeof query.session !== "function") return query;
    return query.session(session) || query;
};

const readOne = async (query) => (query && typeof query.lean === "function" ? query.lean() : query);

const isTransactionUnsupported = (error) => error && (
    error.codeName === "IllegalOperation" ||
    /transactions are not supported|transaction numbers are only allowed|replica set/i.test(error.message || "")
);

const isTransactionConflict = (error) => Boolean(error) && (
    error.code === 112 || error.codeName === "WriteConflict" ||
    (typeof error.hasErrorLabel === "function" && error.hasErrorLabel("TransientTransactionError"))
);

const isDuplicateKey = (error) => Boolean(error) && (
    error.code === 11000 || /E11000/i.test(error.message || "")
);

const mapTransactionError = (error) => {
    if (error && error.expose) return error;
    if (getAuditedTransactionOutcome(error) === TRANSACTION_OUTCOMES.UNCERTAIN) {
        return fail(503, "TRANSACTION_OUTCOME_UNCERTAIN", "The verification outcome could not be confirmed. Verify the record before retrying.");
    }
    if (isTransactionUnsupported(error)) {
        return fail(503, "TRANSACTION_UNSUPPORTED", "Student verification requires MongoDB transaction support");
    }
    if (isDuplicateKey(error)) {
        if (/linkedUser|student_linked_user_unique/i.test(error.message || "")) {
            return fail(409, "USER_ALREADY_LINKED", "A student is already linked to this user account");
        }
        return fail(409, "DUPLICATE_KEY_CONFLICT", "A uniqueness constraint conflict occurred");
    }
    if (isTransactionConflict(error)) {
        return fail(409, "TRANSACTION_CONFLICT_RETRY", "Verification data changed during the request. Please retry.");
    }
    return fail(503, "VERIFICATION_SERVICE_UNAVAILABLE", "The verification operation could not be completed");
};

/**
 * Default authorized issuer verification.
 * Confirms the actor account exists, is active, and holds an active "system_admin" role assignment.
 */
const defaultCheckAuthorizedIssuer = async ({ UserModel, UserRoleModel, RoleModel, actorId, session }) => {
    const actorObjectId = toObjectId(actorId);
    const actor = await readOne(
        withSession(UserModel.findById(actorObjectId).select("_id disabledAt"), session)
    );
    if (!actor) {
        throw fail(401, "ACTOR_NOT_FOUND", "Authentication required");
    }
    if (actor.disabledAt) {
        throw fail(403, "ACTOR_DISABLED", "The acting account is disabled");
    }

    const assignments = await readOne(
        withSession(UserRoleModel.find({ user: actorObjectId, status: "assigned" }).select("role"), session)
    );
    const roleIds = (assignments || []).map((a) => a.role);
    if (!roleIds.length) {
        throw fail(403, "ISSUER_UNAUTHORIZED", "Only authorized administrators may issue verification challenges");
    }

    const adminRole = await readOne(
        withSession(RoleModel.findOne({ _id: { $in: roleIds }, key: "system_admin", active: true }).select("_id"), session)
    );
    if (!adminRole) {
        throw fail(403, "ISSUER_UNAUTHORIZED", "Only authorized administrators may issue verification challenges");
    }

    return actor;
};

/**
 * Factory creating the Student Verification Domain Service.
 */
const createStudentVerificationService = ({
    StudentVerificationModel = StudentVerification,
    StudentModel = Student,
    UserModel = User,
    UserRoleModel = UserRole,
    RoleModel = Role,
    AuditLogModel = AuditLog,
    emailDeliveryService = defaultEmailService,
    cryptoService = defaultCrypto,
    connection = StudentVerificationModel.db,
    transactionRunner = runAuditedTransaction,
    readiness = isStudentVerificationReady,
    isAuthorizedIssuer,
    now = () => new Date()
} = {}) => {
    const ensureReady = () => {
        if (typeof readiness === "function" && !readiness()) {
            throw fail(503, "SERVICE_UNAVAILABLE", "Student verification service is not ready");
        }
    };

    const verifyIssuer = async (actorId, session) => {
        if (typeof isAuthorizedIssuer === "function") {
            const authorized = await isAuthorizedIssuer(actorId, { session });
            if (!authorized) {
                throw fail(403, "ISSUER_UNAUTHORIZED", "Only authorized administrators may issue verification challenges");
            }
            return;
        }
        await defaultCheckAuthorizedIssuer({
            UserModel,
            UserRoleModel,
            RoleModel,
            actorId,
            session
        });
    };

    /**
     * Issue a verification challenge for a student record and intended user account.
     */
    const issueVerificationChallenge = async ({ actorId, studentId, intendedUserId } = {}) => {
        ensureReady();

        validateId(actorId, "INVALID_ACTOR_ID", "A valid actor ID is required");
        validateId(studentId, "INVALID_STUDENT_ID", "A valid student ID is required");
        validateId(intendedUserId, "INVALID_USER_ID", "A valid intended user ID is required");

        const actorObjectId = toObjectId(actorId);
        const studentObjectId = toObjectId(studentId);
        const intendedUserObjectId = toObjectId(intendedUserId);

        // 1. Enforce authorized-issuer contract
        await verifyIssuer(actorObjectId);

        // 2. Validate target student
        const student = await readOne(
            StudentModel.findById(studentObjectId).select("_id name studentNumber linkedUser identityVerifiedAt identityVerifiedBy")
        );
        if (!student) {
            throw fail(404, "STUDENT_NOT_FOUND", "Student not found");
        }
        if (student.linkedUser || student.identityVerifiedAt || student.identityVerifiedBy) {
            throw fail(409, "STUDENT_ALREADY_VERIFIED", "This student identity record has already been verified");
        }

        // 3. Validate intended user account
        const intendedUser = await readOne(
            UserModel.findById(intendedUserObjectId).select("_id name email disabledAt")
        );
        if (!intendedUser) {
            throw fail(404, "USER_NOT_FOUND", "Intended user account not found");
        }
        if (intendedUser.disabledAt) {
            throw fail(409, "USER_DISABLED", "Verification challenges cannot be issued for a disabled account");
        }
        if (typeof intendedUser.email !== "string" || !intendedUser.email.trim()) {
            throw fail(400, "USER_EMAIL_MISSING", "Intended user does not have a valid registered email address");
        }

        // 4. Verify intended user is not already linked to another student
        const existingLink = await readOne(
            StudentModel.findOne({ linkedUser: intendedUserObjectId }).select("_id")
        );
        if (existingLink) {
            throw fail(409, "USER_ALREADY_LINKED", "A student is already linked to this user account");
        }

        const currentTime = now();

        // 5. Check existing verification document for cooldown and reissuance invariants
        const existingVerification = await readOne(
            StudentVerificationModel.findOne({ student: studentObjectId }).select("+codeDigest")
        );

        if (existingVerification) {
            if (existingVerification.consumedAt) {
                throw fail(409, "STUDENT_ALREADY_VERIFIED", "This student identity record has already been verified");
            }
            if (existingVerification.cooldownUntil && new Date(existingVerification.cooldownUntil).getTime() > currentTime.getTime()) {
                const remainingMinutes = Math.ceil((new Date(existingVerification.cooldownUntil).getTime() - currentTime.getTime()) / 60000);
                throw fail(429, "COOLDOWN_ACTIVE", `Cannot issue a new verification challenge while cooldown is active. Cooldown expires in ${remainingMinutes} minute(s).`);
            }
        }

        // 6. Generate cryptographic secrets
        const verificationCode = cryptoService.generateVerificationCode();
        const codeDigest = cryptoService.digestVerificationCode(verificationCode);
        const challengeId = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString("hex");

        const issuedAt = currentTime;
        const expiresAt = new Date(issuedAt.getTime() + CHALLENGE_EXPIRY_MS);

        // 7. Dispatch email BEFORE persisting active challenge record
        // Dual-write constraint: Out-of-band email dispatch and database persistence
        // cannot be atomic across external network transports. Disagreeable states are
        // handled fail-closed: dispatching before persistence guarantees that an email
        // transport failure never leaves an unreachable active challenge in the database.
        await emailDeliveryService.sendStudentVerificationEmail({
            to: intendedUser.email,
            studentName: student.name,
            studentNumber: student.studentNumber,
            verificationCode,
            expiresAt
        });

        // 8. Persist challenge record (upsert by unique student identifier)
        const updateFields = {
            student: studentObjectId,
            challengeId,
            intendedUser: intendedUserObjectId,
            codeDigest,
            issuedAt,
            expiresAt,
            failedAttempts: 0,
            issuedBy: actorObjectId
        };

        const updateOperation = {
            $set: updateFields,
            $unset: {
                cooldownUntil: 1,
                consumedAt: 1
            }
        };

        try {
            await StudentVerificationModel.findOneAndUpdate(
                { student: studentObjectId },
                updateOperation,
                { upsert: true, new: true, runValidators: true }
            );
        } catch (dbError) {
            // Dual-write edge case: email was dispatched, but database persistence failed.
            // Fail closed: the dispatched code matches no active challenge record in the DB,
            // preventing unauthorized linkage.
            throw fail(503, "PERSISTENCE_FAILED", "Verification challenge could not be recorded after dispatch. Please retry.");
        }

        // 9. Return safe response without code
        return {
            challengeId,
            expiresAt
        };
    };

    /**
     * Verify a challenge and atomically link the student record within an audited transaction.
     */
    const verifyStudentChallenge = async ({ challengeId, code, claimantUserId } = {}) => {
        ensureReady();

        validateId(claimantUserId, "INVALID_CLAIMANT_ID", "A valid claimant user ID is required");
        if (typeof challengeId !== "string" || !challengeId.trim()) {
            throw fail(400, "INVALID_CHALLENGE_ID", "A valid challenge ID is required");
        }
        if (typeof code !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(code)) {
            throw fail(400, "INVALID_VERIFICATION_CODE", "Verification code format is invalid");
        }

        const normalizedChallengeId = challengeId.trim();
        const claimantObjectId = toObjectId(claimantUserId);
        const currentTime = now();

        // 1. Look up challenge document
        const challenge = await StudentVerificationModel.findOne({ challengeId: normalizedChallengeId })
            .select("+codeDigest");

        if (!challenge) {
            throw fail(404, "CHALLENGE_NOT_FOUND", "Invalid verification challenge");
        }

        if (challenge.consumedAt) {
            throw fail(409, "CHALLENGE_ALREADY_CONSUMED", "This verification challenge has already been used");
        }

        // 2. Cooldown barrier
        if (challenge.cooldownUntil && new Date(challenge.cooldownUntil).getTime() > currentTime.getTime()) {
            const remainingMinutes = Math.ceil((new Date(challenge.cooldownUntil).getTime() - currentTime.getTime()) / 60000);
            throw fail(429, "COOLDOWN_ACTIVE", `Too many failed attempts. Verification is locked. Please try again in ${remainingMinutes} minute(s).`);
        }

        // 3. Expiration check
        if (currentTime.getTime() > new Date(challenge.expiresAt).getTime()) {
            throw fail(410, "CHALLENGE_EXPIRED", "This verification challenge has expired. Please contact an administrator.");
        }

        // 4. Intended-user claimant match
        if (!challenge.intendedUser || String(challenge.intendedUser) !== String(claimantObjectId)) {
            throw fail(403, "CLAIMANT_MISMATCH", "This verification challenge is bound to another user account");
        }

        // 5. Claimant account status
        const claimantUser = await readOne(
            UserModel.findById(claimantObjectId).select("_id disabledAt")
        );
        if (!claimantUser) {
            throw fail(401, "CLAIMANT_NOT_FOUND", "Authentication required");
        }
        if (claimantUser.disabledAt) {
            throw fail(403, "CLAIMANT_DISABLED", "The claimant account is disabled");
        }

        // 6. Timing-safe verification code check
        const isValidCode = cryptoService.verifyVerificationCode(code, challenge.codeDigest);

        if (!isValidCode) {
            // Atomic conditional increment prevents concurrent attempts from racing past MAX_FAILED_ATTEMPTS
            const updated = await StudentVerificationModel.findOneAndUpdate(
                {
                    _id: challenge._id,
                    consumedAt: { $exists: false },
                    failedAttempts: { $lt: MAX_FAILED_ATTEMPTS },
                    $or: [
                        { cooldownUntil: { $exists: false } },
                        { cooldownUntil: null },
                        { cooldownUntil: { $lte: currentTime } }
                    ]
                },
                {
                    $inc: { failedAttempts: 1 }
                },
                { new: true }
            );

            if (!updated) {
                // Another concurrent request reached the attempt limit or triggered cooldown
                const refreshed = await readOne(
                    StudentVerificationModel.findById(challenge._id).select("cooldownUntil failedAttempts")
                );
                if (refreshed && refreshed.cooldownUntil && new Date(refreshed.cooldownUntil).getTime() > currentTime.getTime()) {
                    const remainingMinutes = Math.ceil((new Date(refreshed.cooldownUntil).getTime() - currentTime.getTime()) / 60000);
                    throw fail(429, "COOLDOWN_ACTIVE", `Too many failed attempts. Verification is locked. Please try again in ${remainingMinutes} minute(s).`);
                }
                throw fail(429, "MAX_ATTEMPTS_EXCEEDED", "Incorrect code. Maximum attempts reached. Verification locked for 30 minutes.");
            }

            if (updated.failedAttempts >= MAX_FAILED_ATTEMPTS) {
                const cooldownUntil = new Date(currentTime.getTime() + COOLDOWN_DURATION_MS);
                await StudentVerificationModel.updateOne(
                    { _id: challenge._id, failedAttempts: { $gte: MAX_FAILED_ATTEMPTS } },
                    {
                        $set: {
                            cooldownUntil
                        }
                    }
                );
                throw fail(429, "MAX_ATTEMPTS_EXCEEDED", "Incorrect code. Maximum attempts reached. Verification locked for 30 minutes.");
            }

            const remainingAttempts = MAX_FAILED_ATTEMPTS - updated.failedAttempts;
            throw fail(400, "INCORRECT_CODE", `Incorrect verification code. ${remainingAttempts} attempt(s) remaining.`);
        }

        // 7. Atomic consumption and identity linking within audited transaction
        try {
            const transactionResult = await transactionRunner({
                connection,
                auditModel: AuditLogModel,
                mutate: async (session) => {
                    const locked = await UserModel.acquireReferenceLock(claimantObjectId, session);
                    if (!locked) {
                        throw fail(401, "CLAIMANT_NOT_FOUND", "Authentication required");
                    }

                    // Conditional update ensures a challenge cannot be consumed concurrently
                    const updatedChallenge = await StudentVerificationModel.findOneAndUpdate(
                        {
                            _id: challenge._id,
                            consumedAt: { $exists: false }
                        },
                        {
                            $set: {
                                consumedAt: currentTime
                            }
                        },
                        { session, new: true }
                    );

                    if (!updatedChallenge) {
                        throw fail(409, "CHALLENGE_ALREADY_CONSUMED", "This verification challenge has already been used");
                    }

                    // Verify student is not already linked
                    const updatedStudent = await StudentModel.findOneAndUpdate(
                        {
                            _id: challenge.student,
                            $or: [
                                { linkedUser: { $exists: false } },
                                { linkedUser: null }
                            ]
                        },
                        {
                            $set: {
                                linkedUser: claimantObjectId,
                                identityVerifiedAt: currentTime,
                                identityVerifiedBy: challenge.issuedBy
                            }
                        },
                        { session, new: true }
                    );

                    if (!updatedStudent) {
                        throw fail(409, "STUDENT_ALREADY_VERIFIED", "This student identity record has already been verified");
                    }

                    return {
                        studentObjectId: toObjectId(challenge.student),
                        studentId: String(challenge.student),
                        linkedUserId: String(claimantObjectId),
                        verifiedAt: currentTime
                    };
                },
                auditEvent: (result) => ({
                    actor: toObjectId(challenge.issuedBy),
                    action: "student.verify",
                    targetType: "Student",
                    targetId: result.studentObjectId,
                    outcome: "success",
                    reason: "staff_verified"
                })
            });

            return {
                verified: true,
                studentId: transactionResult.studentId,
                linkedUser: transactionResult.linkedUserId,
                verifiedAt: transactionResult.verifiedAt
            };
        } catch (error) {
            throw mapTransactionError(error);
        }
    };

    return {
        issueVerificationChallenge,
        verifyStudentChallenge
    };
};

// Default singleton instance
const defaultService = createStudentVerificationService();

module.exports = {
    createStudentVerificationService,
    issueVerificationChallenge: defaultService.issueVerificationChallenge,
    verifyStudentChallenge: defaultService.verifyStudentChallenge,
    CHALLENGE_EXPIRY_MS,
    COOLDOWN_DURATION_MS,
    MAX_FAILED_ATTEMPTS
};
