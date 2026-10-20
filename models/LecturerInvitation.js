const mongoose = require("mongoose");

const lecturerInvitationSchema = new mongoose.Schema({
    email: { type: String, required: true, trim: true, lowercase: true },
    tokenDigest: { type: String, required: true, select: false },
    status: { type: String, enum: ["pending", "accepted", "revoked"], required: true, default: "pending" },
    invitedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    acceptedAt: { type: Date, default: undefined },
    revokedAt: { type: Date, default: undefined },
    invitedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    acceptedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: undefined }
}, { timestamps: true, strict: "throw", autoIndex: false });

lecturerInvitationSchema.index(
    { tokenDigest: 1 },
    { unique: true, name: "lecturer_invitation_digest_unique" }
);
lecturerInvitationSchema.index({ email: 1, status: 1 }, { name: "invitation_email_status_lookup" });
lecturerInvitationSchema.index({ expiresAt: 1 }, { name: "invitation_expiry_lookup" });

module.exports = mongoose.model("LecturerInvitation", lecturerInvitationSchema);
