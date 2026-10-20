const Program = require("../models/Program");
const Department = require("../models/Department");
const { runAuditedTransaction } = require("../services/auditedTransaction");
const { getValidationErrorMessage } = require("../services/safeErrorMessages");
const isTransactionUnsupported = (error) => error.codeName === "IllegalOperation" ||
    /transactions are not supported|transaction numbers are only allowed|replica set/i.test(error.message);

const hasNormalizedCode = async (code, department, session) => {
    const matches = await Program.aggregate([
        { $match: { department } },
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

const getAllPrograms = async (req, res, next) => {
    try {
        const programs = await Program.find()
            .populate("department", "name code organizationalUnit")
            .sort({ name: 1 });
        return res.status(200).json(programs);
    } catch (error) {
        return next(error);
    }
};

const createProgram = async (req, res, next) => {
    try {
        if (!Program.indexesReady) {
            return res.status(503).json({ message: "Program code index is unavailable; creation is paused." });
        }
        const { name, code, department, description } = req.body;
        if (typeof name !== "string" || !name.trim() || typeof code !== "string" || !code.trim() || !department) {
            return res.status(400).json({ message: "Name, code, and department are required" });
        }

        const normalizedCode = code.trim().toUpperCase();
        const program = await runAuditedTransaction({
            connection: Program.db,
            mutate: async (session) => {
                const parent = await Department.findById(department).session(session);
                if (!parent) {
                    throw Object.assign(new Error("Department not found"), { statusCode: 404 });
                }
                if (await hasNormalizedCode(normalizedCode, parent._id, session)) {
                    throw Object.assign(new Error("Program code already exists in this department after normalization"), { statusCode: 409 });
                }
                const [createdProgram] = await Program.create([{
                    name: name.trim(),
                    code: normalizedCode,
                    department: parent._id,
                    description: typeof description === "string" ? description.trim() : ""
                }], { session });
                return createdProgram;
            },
            auditEvent: (createdProgram) => ({
                actor: req.user._id,
                action: "program.create",
                targetType: "Program",
                targetId: createdProgram._id,
                outcome: "success"
            })
        });
        req.auditRecorded = true;
        return res.status(201).json(program);
    } catch (error) {
        if (error.statusCode === 404 || error.statusCode === 409) {
            return res.status(error.statusCode).json({ message: error.message });
        }
        if (isTransactionUnsupported(error)) {
            return res.status(503).json({ message: "Creating a program safely requires MongoDB transaction support (a replica set)." });
        }
        if (error.code === 11000) {
            return res.status(409).json({ message: "Program code already exists in this department" });
        }
        if (error.name === "CastError") {
            return res.status(400).json({ message: "Invalid department ID" });
        }
        if (error.name === "ValidationError") {
            return res.status(400).json({ message: getValidationErrorMessage(error) });
        }
        return next(error);
    }
};

module.exports = { getAllPrograms, createProgram };
