const mongoose = require("mongoose");

const permissionSchema = new mongoose.Schema({
    key: { type: String, required: true, immutable: true, trim: true },
    resource: { type: String, required: true, trim: true },
    action: { type: String, required: true, trim: true },
    description: { type: String, default: "" }
}, { timestamps: true, strict: "throw", autoIndex: false });

permissionSchema.index({ key: 1 }, { unique: true, name: "permission_key_unique" });
permissionSchema.index(
    { resource: 1, action: 1 },
    { unique: true, name: "permission_resource_action_unique" }
);

module.exports = mongoose.model("Permission", permissionSchema);
