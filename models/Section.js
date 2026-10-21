
const mongoose = require("mongoose");
const crypto = require("crypto");

const sectionSchema = new mongoose.Schema(
    {
        name: {
            type: String,
            required: [true, "Section name is required"],
            trim: true
        },
        class: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Class",
            required: [true, "Class is required"]
        },
        capacity: {
            type: Number,
            min: [1, "Section capacity must be at least 1"],
            default: 40
        },
        createdBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true
        }
    },
    {
        timestamps: true,
        // Required indexes are checked read-only by startup readiness.
        autoIndex: false
    }
);

sectionSchema.index(
    { name: 1, class: 1 },
    { unique: true }
);

// All transactions that protect Section references write to this same document.
// The temporary field is removed before the transaction can commit.
sectionSchema.statics.acquireReferenceLock = async function (id, session) {
    const lockField = `__astuTxnLock_${crypto.randomUUID().replace(/-/g, "")}`;
    const locked = await this.collection.updateOne(
        { _id: id },
        { $set: { [lockField]: true } },
        { session }
    );
    if (locked.matchedCount !== 1) {
        return false;
    }

    await this.collection.updateOne(
        { _id: id },
        { $unset: { [lockField]: "" } },
        { session }
    );
    return true;
};

module.exports = mongoose.model("Section", sectionSchema);
