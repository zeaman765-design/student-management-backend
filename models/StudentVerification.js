const mongoose = require("mongoose");

const studentVerificationSchema = new mongoose.Schema({
    student: { type: mongoose.Schema.Types.ObjectId, ref: "Student", required: true, immutable: true },
    // Optional so existing verification records remain valid. New challenge
    // flows can bind an opaque challenge to the authenticated account that
    // requested it without inferring identity from Student fields.
    challengeId: { type: String, trim: true, minlength: 1, immutable: true },
    intendedUser: { type: mongoose.Schema.Types.ObjectId, ref: "User", immutable: true },
    codeDigest: { type: String, required: true, select: false },
    issuedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    failedAttempts: { type: Number, required: true, min: 0, max: 5, default: 0 },
    cooldownUntil: { type: Date, default: undefined },
    consumedAt: { type: Date, default: undefined },
    issuedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true }
}, { timestamps: true, strict: "throw", autoIndex: false });

// Keep one durable identity record so reissuing a code cannot reset attempts.
// Expired rows are retained; expiration must be checked by future atomic logic.
studentVerificationSchema.index(
    { student: 1 },
    { unique: true, name: "student_verification_identity_unique" }
);
studentVerificationSchema.index({ expiresAt: 1 }, { name: "verification_expiry_lookup" });
studentVerificationSchema.index({ cooldownUntil: 1 }, { name: "verification_cooldown_lookup" });
// Legacy records without challengeId are excluded. This declaration does not
// create the index; reviewed index deployment and feature readiness are separate.
studentVerificationSchema.index(
    { challengeId: 1 },
    {
        unique: true,
        name: "student_verification_challenge_unique",
        partialFilterExpression: { challengeId: { $type: "string" } }
    }
);

module.exports = mongoose.model("StudentVerification", studentVerificationSchema);
