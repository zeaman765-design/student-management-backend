const mongoose = require("mongoose");

const userRoleSchema = new mongoose.Schema({
    user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, immutable: true },
    role: { type: mongoose.Schema.Types.ObjectId, ref: "Role", required: true, immutable: true },
    status: { type: String, enum: ["assigned", "revoked"], required: true },
    assignedAt: { type: Date, required: true, default: Date.now },
    assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    revokedAt: {
        type: Date,
        default: undefined,
        required: function () { return this.status === "revoked"; },
        validate: {
            validator: function (value) { return this.status !== "assigned" || value === undefined || value === null; },
            message: "Assigned roles cannot include revocation timestamps"
        }
    },
    revokedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: undefined,
        required: function () { return this.status === "revoked"; },
        validate: {
            validator: function (value) { return this.status !== "assigned" || value === undefined || value === null; },
            message: "Assigned roles cannot include a revocation actor"
        }
    },
    revocationReason: {
        type: String,
        trim: true,
        default: undefined,
        validate: {
            validator: function (value) { return this.status !== "assigned" || value === undefined || value === null; },
            message: "Assigned roles cannot include a revocation reason"
        }
    }
}, { timestamps: true, strict: "throw", autoIndex: false });

// Revoked assignment rows remain as history. A later grant is a new row;
// at most one currently assigned copy of a user/role pair may exist.
userRoleSchema.index(
    { user: 1, role: 1 },
    {
        unique: true,
        partialFilterExpression: { status: "assigned" },
        name: "one_active_user_role"
    }
);
userRoleSchema.index({ user: 1, status: 1 }, { name: "user_role_status_lookup" });

module.exports = mongoose.model("UserRole", userRoleSchema);
