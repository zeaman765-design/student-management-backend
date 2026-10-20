
const mongoose = require("mongoose");
const crypto = require("crypto");

const academicYearSchema = new mongoose.Schema(
    {
        name: {
            type: String,
            required: [true, "Academic year name is required"],
            unique: true,
            trim: true
        },

        startDate: {
            type: Date,
            required: [true, "Start date is required"]
        },

        endDate: {
            type: Date,
            required: [true, "End date is required"]
        },

        isCurrent: {
            type: Boolean,
            default: false
        }
    },
    {
        timestamps: true,
        // Indexes are prepared after MongoDB is connected and existing data is checked.
        autoIndex: false
    }
);

// Zero current years is allowed only during initial setup. This partial unique
// index permits zero or one current year and rejects a second current year.
academicYearSchema.index(
    { isCurrent: 1 },
    {
        unique: true,
        partialFilterExpression: { isCurrent: true },
        name: "one_current_academic_year"
    }
);

academicYearSchema.statics.checkSafeIndexes = async function () {
    this.nameIndexReady = false;
    this.currentYearIndexReady = false;
    return require("../services/academicReferenceIndexReadiness").checkModelReadiness(this);
};

academicYearSchema.statics.hasNormalizedName = async function (name, excludeId) {
    const pipeline = [];
    if (excludeId) {
        pipeline.push({ $match: { _id: { $ne: excludeId } } });
    }
    pipeline.push(
        { $match: { $expr: { $eq: [{ $type: "$name" }, "string"] } } },
        { $addFields: { __normalizedName: { $trim: { input: "$name" } } } },
        { $match: { __normalizedName: name.trim() } },
        { $limit: 1 }
    );
    return (await this.aggregate(pipeline)).length > 0;
};

// Create a short-lived write to the academic-year document inside a transaction.
// Other operations that coordinate through the same year then conflict and retry.
academicYearSchema.statics.acquireReferenceLock = async function (id, session) {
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

const AcademicYear = mongoose.model("AcademicYear", academicYearSchema);
AcademicYear.currentYearIndexReady = false;
AcademicYear.nameIndexReady = false;

module.exports = AcademicYear;
