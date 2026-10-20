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

const organizationalUnitSchema = new mongoose.Schema(
    {
        name: { type: String, required: true, trim: true },
        code: { type: String, required: true, trim: true, uppercase: true },
        description: { type: String, trim: true, default: "" },
        isActive: { type: Boolean, default: true }
    },
    { timestamps: true, autoIndex: false }
);

organizationalUnitSchema.index({ code: 1 }, { unique: true });

organizationalUnitSchema.statics.checkSafeIndexes = async function () {
    this.indexesReady = false;
    return require("../services/academicReferenceIndexReadiness").checkModelReadiness(this);
};

organizationalUnitSchema.statics.hasNormalizedCode = async function (code) {
    const matches = await this.aggregate([
        { $addFields: { normalizedCode: normalizedCodeExpression } },
        { $match: { normalizedCode: code.trim().toUpperCase() } },
        { $limit: 1 },
        { $project: { _id: 1 } }
    ]);
    return matches.length > 0;
};

const OrganizationalUnit = mongoose.model("OrganizationalUnit", organizationalUnitSchema);
OrganizationalUnit.indexesReady = false;

module.exports = OrganizationalUnit;
