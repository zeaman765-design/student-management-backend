const mongoose = require("mongoose");

const rolePermissionSchema = new mongoose.Schema({
    role: { type: mongoose.Schema.Types.ObjectId, ref: "Role", required: true },
    permission: { type: mongoose.Schema.Types.ObjectId, ref: "Permission", required: true },
    grantedAt: { type: Date, default: Date.now },
    grantedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: undefined }
}, { timestamps: true, strict: "throw", autoIndex: false });

rolePermissionSchema.index(
    { role: 1, permission: 1 },
    { unique: true, name: "role_permission_pair_unique" }
);

module.exports = mongoose.model("RolePermission", rolePermissionSchema);
