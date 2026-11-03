"use strict";

const mongoose = require("mongoose");
const defaultVerificationService = require("../services/studentVerificationService");

const isObjectId = (value) => (typeof value === "string" || value instanceof mongoose.Types.ObjectId) &&
    mongoose.isValidObjectId(value);

const createStudentVerificationController = ({
    verificationService = defaultVerificationService
} = {}) => {
    const handleServiceError = (error, res, next) => {
        if (error && error.expose && error.statusCode) {
            return res.status(error.statusCode).json({
                message: error.message || "Request failed"
            });
        }
        return next ? next(error) : res.status(500).json({ message: "An unexpected error occurred" });
    };

    /**
     * POST /api/students/:id/verification/challenge
     * Authorized administrator issues a verification challenge.
     * Destination email is resolved server-side from the intended user's account.
     */
    const issueChallenge = async (req, res, next) => {
        try {
            if (!req.user || !req.user._id) {
                return res.status(401).json({ message: "Authentication required" });
            }

            const studentId = req.params?.id;
            if (!isObjectId(studentId)) {
                return res.status(400).json({ message: "A valid student ID is required" });
            }

            const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
            const intendedUserId = body.intendedUser;
            if (!isObjectId(intendedUserId)) {
                return res.status(400).json({ message: "A valid intended user ID is required" });
            }

            // Actor ID derived strictly from authenticated user.
            // Body-supplied emails, issuer claims, or roles are completely ignored.
            const result = await verificationService.issueVerificationChallenge({
                actorId: req.user._id,
                studentId,
                intendedUserId
            });

            return res.status(201).json({
                message: "Verification challenge issued successfully",
                challengeId: result.challengeId,
                expiresAt: result.expiresAt
            });
        } catch (error) {
            return handleServiceError(error, res, next);
        }
    };

    /**
     * POST /api/students/verification/verify
     * Authenticated claimant submits a challenge and verification code.
     * Claimant identity is derived strictly from authenticated req.user._id.
     */
    const verifyChallenge = async (req, res, next) => {
        try {
            if (!req.user || !req.user._id) {
                return res.status(401).json({ message: "Authentication required" });
            }

            const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
            const challengeId = typeof body.challengeId === "string" ? body.challengeId.trim() : "";
            const code = typeof body.code === "string" ? body.code.trim() : "";

            if (!challengeId) {
                return res.status(400).json({ message: "A valid challenge ID is required" });
            }
            if (!code || !/^[A-Za-z0-9_-]{43}$/.test(code)) {
                return res.status(400).json({ message: "Verification code format is invalid" });
            }

            // Claimant identity is derived strictly from authenticated session.
            // Any caller-supplied claimant ID in request body is ignored.
            const result = await verificationService.verifyStudentChallenge({
                challengeId,
                code,
                claimantUserId: req.user._id
            });

            return res.status(200).json({
                message: "Identity verified successfully. Student record is now linked.",
                studentId: result.studentId,
                linkedUser: result.linkedUser,
                verifiedAt: result.verifiedAt
            });
        } catch (error) {
            return handleServiceError(error, res, next);
        }
    };

    // Annotate permission attribution for route security auditing
    issueChallenge.permissionKey = "student_verifications:create";
    verifyChallenge.permissionKey = "student_verifications:verify";

    return {
        issueChallenge,
        verifyChallenge
    };
};

const defaultController = createStudentVerificationController();

module.exports = {
    createStudentVerificationController,
    issueChallenge: defaultController.issueChallenge,
    verifyChallenge: defaultController.verifyChallenge
};
