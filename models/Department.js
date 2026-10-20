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

const departmentSchema = new mongoose.Schema(
    {
        name: { type: String, required: true, trim: true },
        code: { type: String, required: true, trim: true, uppercase: true },
        organizationalUnit: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "OrganizationalUnit",
            required: true
        },
        description: { type: String, trim: true, default: "" },
        isActive: { type: Boolean, default: true }
    },
    { timestamps: true, autoIndex: false }
);

departmentSchema.index(
    { organizationalUnit: 1, code: 1 },
    { unique: true }
);

departmentSchema.statics.checkSafeIndexes = async function () {
    this.indexesReady = false;
    return require("../services/academicReferenceIndexReadiness").checkModelReadiness(this);
};

departmentSchema.statics.hasNormalizedCode = async function (code, organizationalUnit) {
    const matches = await this.aggregate([
        { $match: { organizationalUnit } },
        { $addFields: { normalizedCode: normalizedCodeExpression } },
        { $match: { normalizedCode: code.trim().toUpperCase() } },
        { $limit: 1 },
        { $project: { _id: 1 } }
    ]);
    return matches.length > 0;
};

const Department = mongoose.model("Department", departmentSchema);
Department.indexesReady = false;

module.exports = Department;
