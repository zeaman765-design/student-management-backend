
const Section = require("../models/Section");
const Class = require("../models/Class");
const Student = require("../models/student");
const {
    runAuditedTransaction,
    TRANSACTION_OUTCOMES,
    getAuditedTransactionOutcome
} = require("../services/auditedTransaction");

const makeError = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const isTransactionUnsupported = (error) => error.codeName === "IllegalOperation" ||
    /transactions are not supported|transaction numbers are only allowed|replica set/i.test(error.message);
// Used by createSection (pre-existing simple pattern)
const isTransactionConflict = (error) => error.code === 112 || error.codeName === "WriteConflict" ||
    error.hasErrorLabel?.("TransientTransactionError");
// Used by deleteSection (walk cause chain, mirrors classController)
const hasTransactionConflictSignal = (error) => {
    const seen = new Set();
    let current = error;
    while (current && !seen.has(current)) {
        seen.add(current);
        if (current.code === 112 || current.codeName === "WriteConflict" ||
            current.hasErrorLabel?.("TransientTransactionError")) return true;
        current = current.cause;
    }
    return false;
};
const isKnownUncommittedTransactionConflict = (error) =>
    getAuditedTransactionOutcome(error) === TRANSACTION_OUTCOMES.NOT_COMMITTED &&
    hasTransactionConflictSignal(error);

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

const deleteSection = async (req, res, next) => {
    try {
        const { id } = req.params;

        // Validate the section ID as a 24-character hexadecimal ObjectId.
        if (!/^[0-9a-fA-F]{24}$/.test(id)) {
            return res.status(400).json({ message: "Invalid section ID" });
        }

        await runAuditedTransaction({
            connection: Section.db,
            mutate: async (session) => {
                let existingSection = await Section.findById(id).session(session);
                if (!existingSection) {
                    throw makeError(404, "Section not found");
                }

                // Acquire the Section reference lock. This is the same lock that
                // createStudent and updateStudent acquire when assigning a student
                // to this section, which makes deletion and assignment mutually exclusive.
                const locked = await Section.acquireReferenceLock(existingSection._id, session);
                if (!locked) {
                    throw makeError(404, "Section not found");
                }

                // Re-read after the coordinating lock write, inside the transaction.
                existingSection = await Section.findById(id).session(session);
                if (!existingSection) {
                    throw makeError(404, "Section not found");
                }

                // Reject if any student is still assigned to this section.
                const assignedStudent = await Student.findOne({ section: existingSection._id }).session(session);
                if (assignedStudent) {
                    throw makeError(409, "Cannot delete this section because students are still assigned to it");
                }

                const deletion = await Section.deleteOne({ _id: existingSection._id }, { session });
                if (deletion.deletedCount !== 1) {
                    throw makeError(409, "Section changed during deletion; no record was deleted");
                }
                return existingSection._id;
            },
            auditEvent: (deletedSectionId) => ({
                actor: req.user._id,
                action: "section.delete",
                targetType: "Section",
                targetId: deletedSectionId,
                outcome: "success"
            })
        });
        req.auditRecorded = true;

        return res.status(200).json({ message: "Section deleted successfully" });
    } catch (error) {
        const outcome = getAuditedTransactionOutcome(error);
        if (outcome === TRANSACTION_OUTCOMES.UNCERTAIN) {
            return res.status(503).json({
                message: "Section deletion outcome could not be confirmed. Check the record before retrying."
            });
        }
        if (isTransactionUnsupported(error)) {
            error.statusCode = 503;
            error.message = "Deleting a section safely requires MongoDB transaction support (a replica set).";
        } else if (isKnownUncommittedTransactionConflict(error)) {
            error.statusCode = 409;
            error.message = "The section changed during deletion. Please retry the request.";
        }
        return next(error);
    }
};

module.exports = {
    getAllSections,
    createSection,
    deleteSection
};
