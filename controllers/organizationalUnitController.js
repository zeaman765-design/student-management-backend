const OrganizationalUnit = require("../models/OrganizationalUnit");
const { runAuditedTransaction } = require("../services/auditedTransaction");
const { getValidationErrorMessage } = require("../services/safeErrorMessages");
const isTransactionUnsupported = (error) => error.codeName === "IllegalOperation" ||
    /transactions are not supported|transaction numbers are only allowed|replica set/i.test(error.message);

const hasNormalizedCode = async (code, session) => {
    const matches = await OrganizationalUnit.aggregate([
        {
            $addFields: {
                normalizedCode: {
                    $toUpper: {
                        $trim: {
                            input: {
                                $convert: { input: "$code", to: "string", onError: "", onNull: "" }
                            }
                        }
                    }
                }
            }
        },
        { $match: { normalizedCode: code.trim().toUpperCase() } },
        { $limit: 1 },
        { $project: { _id: 1 } }
    ]).session(session);
    return matches.length > 0;
};

const getAllOrganizationalUnits = async (req, res, next) => {
    try {
        const units = await OrganizationalUnit.find().sort({ name: 1 });
        return res.status(200).json(units);
    } catch (error) {
        return next(error);
    }
};

const createOrganizationalUnit = async (req, res, next) => {
    try {
        if (!OrganizationalUnit.indexesReady) {
            return res.status(503).json({ message: "Organizational-unit code index is unavailable; creation is paused." });
        }
        const { name, code, description } = req.body;
        if (typeof name !== "string" || !name.trim() || typeof code !== "string" || !code.trim()) {
            return res.status(400).json({ message: "Name and code are required" });
        }
        const normalizedCode = code.trim().toUpperCase();
        const unit = await runAuditedTransaction({
            connection: OrganizationalUnit.db,
            mutate: async (session) => {
                if (await hasNormalizedCode(normalizedCode, session)) {
                    throw Object.assign(new Error("Organizational unit code already exists after normalization"), { statusCode: 409 });
                }
                const [createdUnit] = await OrganizationalUnit.create([{
                    name: name.trim(),
                    code: normalizedCode,
                    description: typeof description === "string" ? description.trim() : ""
                }], { session });
                return createdUnit;
            },
            auditEvent: (createdUnit) => ({
                actor: req.user._id,
                action: "organizational-unit.create",
                targetType: "OrganizationalUnit",
                targetId: createdUnit._id,
                outcome: "success"
            })
        });
        req.auditRecorded = true;
        return res.status(201).json(unit);
    } catch (error) {
        if (error.statusCode === 409) {
            return res.status(409).json({ message: error.message });
        }
        if (isTransactionUnsupported(error)) {
            return res.status(503).json({ message: "Creating an organizational unit safely requires MongoDB transaction support (a replica set)." });
        }
        if (error.code === 11000) {
            return res.status(409).json({ message: "Organizational unit code already exists" });
        }
        if (error.name === "ValidationError") {
            return res.status(400).json({ message: getValidationErrorMessage(error) });
        }
        return next(error);
    }
};

module.exports = { getAllOrganizationalUnits, createOrganizationalUnit };
