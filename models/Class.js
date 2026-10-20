
const mongoose = require("mongoose");
const crypto = require("crypto");

const classSchema = new mongoose.Schema(
    {
        name: {
            type: String,
            required: [true, "Class name is required"],
            trim: true
        },
        academicYear: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "AcademicYear",
            required: [true, "Academic year is required"]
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

classSchema.index(
    { name: 1, academicYear: 1 },
    { unique: true }
);

// All transactions that protect Class references write to this same document.
// The temporary field is removed before the transaction can commit.
classSchema.statics.acquireReferenceLock = async function (id, session) {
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

module.exports = mongoose.model("Class", classSchema);
