
const Section = require("../models/Section");
const Class = require("../models/Class");
const { runAuditedTransaction } = require("../services/auditedTransaction");

const makeError = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const isTransactionUnsupported = (error) => error.codeName === "IllegalOperation" ||
    /transactions are not supported|transaction numbers are only allowed|replica set/i.test(error.message);
const isTransactionConflict = (error) => error.code === 112 || error.codeName === "WriteConflict" ||
    error.hasErrorLabel?.("TransientTransactionError");

const getAllSections = async (req, res, next) => {
    try {
        const sections = await Section.find()
            .populate("class", "name academicYear")
            .populate("createdBy", "name")
            .sort({ name: 1 });

        return res.status(200).json(sections);
    } catch (error) {
        next(error);
    }
};

const createSection = async (req, res, next) => {
    try {
        const { name, classId, capacity } = req.body;

        if (
            typeof name !== "string" ||
            !name.trim() ||
            typeof classId !== "string" ||
            !classId.trim()
        ) {
            return res.status(400).json({
                message: "Section name and class ID are required"
            });
        }

        if (
            capacity !== undefined &&
            (!Number.isInteger(capacity) || capacity < 1)
        ) {
            return res.status(400).json({
                message: "Capacity must be a positive integer"
            });
        }

        const newSection = await runAuditedTransaction({
            connection: Class.db,
            mutate: async (session) => {
            let parentClass = await Class.findById(classId).session(session);
            if (!parentClass) {
                throw makeError(404, "Class not found");
            }

            const locked = await Class.acquireReferenceLock(parentClass._id, session);
            if (!locked) {
                throw makeError(404, "Class not found");
            }

            parentClass = await Class.findById(classId).session(session);
            if (!parentClass) {
                throw makeError(404, "Class not found");
            }

            const [createdSection] = await Section.create([{
                name: name.trim(),
                class: parentClass._id,
                ...(capacity !== undefined ? { capacity } : {}),
                createdBy: req.user.userId || req.user._id
            }], { session });
            return createdSection;
            },
            auditEvent: (createdSection) => ({
                actor: req.user._id,
                action: "section.create",
                targetType: "Section",
                targetId: createdSection._id,
                outcome: "success"
            })
        });
        req.auditRecorded = true;

        return res.status(201).json(newSection);
    } catch (error) {
        if (isTransactionUnsupported(error)) {
            error.statusCode = 503;
            error.message = "Creating a section safely requires MongoDB transaction support (a replica set).";
            return next(error);
        }
        if (isTransactionConflict(error)) {
            error.statusCode = 409;
            error.message = "The class changed while creating the section. Please retry the request.";
            return next(error);
        }
        if (error.statusCode === 404) {
            return res.status(404).json({ message: error.message });
        }
        if (error.statusCode === 400) {
            return res.status(400).json({ message: error.message });
        }
        if (error.name === "CastError") {
            return res.status(400).json({
                message: "Invalid class ID"
            });
        }

        if (error.code === 11000) {
            return res.status(409).json({
                message: "This section already exists in that class"
            });
        }

        return next(error);
    }
};

module.exports = {
    getAllSections,
    createSection
};
