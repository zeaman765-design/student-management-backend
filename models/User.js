const mongoose = require("mongoose");
const crypto = require("crypto");

const userSchema = new mongoose.Schema(
    {
        name: {
            type: String,
            required: true,
            trim: true
        },

        email: {
            type: String,
            required: true,
            unique: true,
            lowercase: true,
            trim: true
        },

        password: {
            type: String,
            required: true
        },
        role: {
            type: String,
            enum: ["user", "admin"],
            default: "user"
        },
        // Optional security metadata. Legacy role remains for API compatibility
        // and is not a source of new permission grants.
        disabledAt: {
            type: Date,
            default: undefined
        },
        authorizationVersion: {
            type: Number,
            min: 0,
            default: undefined
        }
    },
    {
        timestamps: true,
        // Indexes are verified explicitly before the HTTP listener starts.
        autoIndex: false
    }
);


// All transactions that protect User references write to this same document.
// The temporary field is removed before the transaction can commit.
userSchema.statics.acquireReferenceLock = async function (id, session) {
    const lockField = `__astuTxnLock_${crypto.randomUUID().replace(/-/g, "")}`;
    const targetId = (typeof id === "string" && mongoose.isValidObjectId(id))
        ? new mongoose.Types.ObjectId(id)
        : id;
    const locked = await this.collection.updateOne(
        { _id: targetId },
        { $set: { [lockField]: true } },
        { session }
    );
    if (locked.matchedCount !== 1) {
        return false;
    }

    await this.collection.updateOne(
        { _id: targetId },
        { $unset: { [lockField]: "" } },
        { session }
    );
    return true;
};
const User = mongoose.model("User", userSchema);

module.exports = User;
