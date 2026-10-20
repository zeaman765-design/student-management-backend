const mongoose = require("mongoose");

const initialSystemAdminBootstrapSchema = new mongoose.Schema({
    targetUser: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    roleAssignment: { type: mongoose.Schema.Types.ObjectId, ref: "UserRole", required: true },
    actor: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    completedAt: { type: Date, required: true }
}, { _id: false, strict: "throw" });

const roleSchema = new mongoose.Schema({
    key: {
        type: String,
        enum: ["student", "lecturer", "academic_staff", "system_admin"],
        required: true,
        immutable: true
    },
    label: { type: String, required: true, trim: true },
    description: { type: String, default: "" },
    active: { type: Boolean, default: true },
    // A durable, one-time gate for the initial system-admin grant. It is set
    // atomically with the assignment and audit event, and is never cleared by
    // the bootstrap procedure, including after a later revocation.
    initialSystemAdminBootstrap: {
        type: initialSystemAdminBootstrapSchema,
        default: undefined
    }
}, { timestamps: true, strict: "throw", autoIndex: false });

roleSchema.index({ key: 1 }, { unique: true, name: "role_key_unique" });

module.exports = mongoose.model("Role", roleSchema);
