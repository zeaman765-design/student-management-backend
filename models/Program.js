const mongoose = require("mongoose");

const normalizedCodeExpression = {
    $toUpper: {
        $trim: {
            input: {
                $convert: { input: "$code", to: "string", onError: "", onNull: "" }
            }
        }
    }
};

const programSchema = new mongoose.Schema(
    {
        name: { type: String, required: true, trim: true },
        code: { type: String, required: true, trim: true, uppercase: true },
        department: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Department",
            required: true
        },
        description: { type: String, trim: true, default: "" },
        isActive: { type: Boolean, default: true }
    },
    { timestamps: true, autoIndex: false }
);

programSchema.index({ department: 1, code: 1 }, { unique: true });

programSchema.statics.checkSafeIndexes = async function () {
    this.indexesReady = false;
    return require("../services/academicReferenceIndexReadiness").checkModelReadiness(this);
};

programSchema.statics.hasNormalizedCode = async function (code, department) {
    const matches = await this.aggregate([
        { $match: { department } },
        { $addFields: { normalizedCode: normalizedCodeExpression } },
        { $match: { normalizedCode: code.trim().toUpperCase() } },
        { $limit: 1 },
        { $project: { _id: 1 } }
    ]);
    return matches.length > 0;
};

const Program = mongoose.model("Program", programSchema);
Program.indexesReady = false;

module.exports = Program;
