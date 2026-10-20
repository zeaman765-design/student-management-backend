const Department = require("../models/Department");
const OrganizationalUnit = require("../models/OrganizationalUnit");
const { runAuditedTransaction } = require("../services/auditedTransaction");
const { getValidationErrorMessage } = require("../services/safeErrorMessages");
const isTransactionUnsupported = (error) => error.codeName === "IllegalOperation" ||
    /transactions are not supported|transaction numbers are only allowed|replica set/i.test(error.message);

const hasNormalizedCode = async (code, organizationalUnit, session) => {
    const matches = await Department.aggregate([
        { $match: { organizationalUnit } },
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

const getAllDepartments = async (req, res, next) => {
    try {
        const departments = await Department.find()
            .populate("organizationalUnit", "name code")
            .sort({ name: 1 });
        return res.status(200).json(departments);
    } catch (error) {
        return next(error);
    }
};

const createDepartment = async (req, res, next) => {
    try {
        if (!Department.indexesReady) {
            return res.status(503).json({ message: "Department code index is unavailable; creation is paused." });
        }
        const { name, code, organizationalUnit, description } = req.body;
        if (typeof name !== "string" || !name.trim() || typeof code !== "string" || !code.trim() || !organizationalUnit) {
            return res.status(400).json({ message: "Name, code, and organizational unit are required" });
        }

        const normalizedCode = code.trim().toUpperCase();
        const department = await runAuditedTransaction({
            connection: Department.db,
            mutate: async (session) => {
                const parent = await OrganizationalUnit.findById(organizationalUnit).session(session);
                if (!parent) {
                    throw Object.assign(new Error("Organizational unit not found"), { statusCode: 404 });
                }
                if (await hasNormalizedCode(normalizedCode, parent._id, session)) {
                    throw Object.assign(new Error("Department code already exists in this organizational unit after normalization"), { statusCode: 409 });
                }
                const [createdDepartment] = await Department.create([{
                    name: name.trim(),
                    code: normalizedCode,
                    organizationalUnit: parent._id,
                    description: typeof description === "string" ? description.trim() : ""
                }], { session });
                return createdDepartment;
            },
            auditEvent: (createdDepartment) => ({
                actor: req.user._id,
                action: "department.create",
                targetType: "Department",
                targetId: createdDepartment._id,
                outcome: "success"
            })
        });
        req.auditRecorded = true;
        return res.status(201).json(department);
    } catch (error) {
        if (error.statusCode === 404 || error.statusCode === 409) {
            return res.status(error.statusCode).json({ message: error.message });
        }
        if (isTransactionUnsupported(error)) {
            return res.status(503).json({ message: "Creating a department safely requires MongoDB transaction support (a replica set)." });
        }
        if (error.code === 11000) {
            return res.status(409).json({ message: "Department code already exists in this organizational unit" });
        }
        if (error.name === "CastError") {
            return res.status(400).json({ message: "Invalid organizational unit ID" });
        }
        if (error.name === "ValidationError") {
            return res.status(400).json({ message: getValidationErrorMessage(error) });
        }
        return next(error);
    }
};

module.exports = { getAllDepartments, createDepartment };
