const mongoose = require("mongoose");

const auditLogSchema = new mongoose.Schema({
    actor: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: undefined },
    action: { type: String, required: true, trim: true },
    targetType: { type: String, required: true, trim: true },
    targetId: { type: String, default: undefined },
    subjectUserId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: undefined },
    roleId: { type: mongoose.Schema.Types.ObjectId, ref: "Role", default: undefined },
    outcome: { type: String, enum: ["success", "failure"], required: true },
    reason: { type: String, default: undefined },
    requestId: { type: String, default: undefined },
    occurredAt: { type: Date, required: true, default: Date.now }
}, { strict: "throw", autoIndex: false });

auditLogSchema.index({ occurredAt: -1 }, { name: "audit_time_lookup" });
auditLogSchema.index({ actor: 1, occurredAt: -1 }, { name: "audit_actor_time_lookup" });
auditLogSchema.index({ targetType: 1, targetId: 1, occurredAt: -1 }, { name: "audit_subject_time_lookup" });

module.exports = mongoose.model("AuditLog", auditLogSchema);
