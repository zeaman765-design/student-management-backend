
const Class = require("../models/Class");
const AcademicYear = require("../models/AcademicYear");
const Section = require("../models/Section");
const Student = require("../models/student");
const {
    runAuditedTransaction,
    TRANSACTION_OUTCOMES,
    getAuditedTransactionOutcome
} = require("../services/auditedTransaction");

const makeError = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const isTransactionUnsupported = (error) => error.codeName === "IllegalOperation" ||
    /transactions are not supported|transaction numbers are only allowed|replica set/i.test(error.message);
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
const getAllClasses = async (req, res, next) => {
    try {
        const classes = await Class.find()
            .populate("academicYear", "name startDate endDate isCurrent")
            .populate("createdBy", "name")
            .sort({ name: 1 });

        return res.status(200).json(classes);
    } catch (error) {
        next(error);
    }
};

const createClass = async (req, res, next) => {
    try {
        const { name, academicYear } = req.body;

        if (
            typeof name !== "string" ||
            !name.trim() ||
            typeof academicYear !== "string" ||
            !academicYear.trim()
        ) {
            return res.status(400).json({
                message: "Class name and academic year are required"
            });
        }

        const newClass = await runAuditedTransaction({
            connection: Class.db,
            mutate: async (session) => {
            const yearExists = await AcademicYear.findById(academicYear).session(session);
            if (!yearExists) {
                throw makeError(404, "Academic year not found");
            }

            const locked = await AcademicYear.acquireReferenceLock(yearExists._id, session);
            if (!locked) {
                throw makeError(404, "Academic year not found");
            }

            const [createdClass] = await Class.create([{
                name: name.trim(),
                academicYear: yearExists._id,
                createdBy: req.user.userId || req.user._id
            }], { session });
            return createdClass;
            },
            auditEvent: (createdClass) => ({
                actor: req.user._id,
                action: "class.create",
                targetType: "Class",
                targetId: createdClass._id,
                outcome: "success"
            })
        });
        req.auditRecorded = true;

        try {
            const populatedClass = await Class.findById(newClass._id)
                .populate("academicYear", "name startDate endDate isCurrent")
                .populate("createdBy", "name");

            if (populatedClass) {
                return res.status(201).json(populatedClass);
            }
        } catch (responseError) {
            console.error("Class was created, but its populated response could not be loaded:", responseError.message);
        }

        // The transaction has already committed; return the created record and
        // make the response-loading issue explicit instead of implying rollback.
        return res.status(201).json({
            ...newClass.toObject(),
            responseWarning: "Class was created, but populated related details could not be loaded."
        });
    } catch (error) {
        if (isTransactionUnsupported(error)) {
            error.statusCode = 503;
            error.message = "Creating a class safely requires MongoDB transaction support (a replica set).";
        } else if (isKnownUncommittedTransactionConflict(error)) {
            return res.status(409).json({
                message: "The academic year changed during class creation. Please retry the request."
            });
        }
        if (error.name === "CastError") {
            return res.status(400).json({
                message: "Invalid academic year ID"
            });
        }

        if (error.code === 11000) {
            return res.status(409).json({
                message: "This class already exists for that academic year"
            });
        }

        return next(error);
    }
};

const updateClass = async (req, res, next) => {
    try {
        const { id } = req.params;

        if (!/^[0-9a-fA-F]{24}$/.test(id)) {
            return res.status(400).json({
                message: "Invalid class ID"
            });
        }

        if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
            return res.status(400).json({
                message: "Invalid request payload"
            });
        }

        const allowedKeys = ["name", "academicYear"];
        const bodyKeys = Object.keys(req.body);
        const unexpectedKeys = bodyKeys.filter((k) => !allowedKeys.includes(k));
        if (unexpectedKeys.length > 0) {
            return res.status(400).json({
                message: "Update payload contains unsupported fields"
            });
        }

        const { name, academicYear } = req.body;
        if (name === undefined && academicYear === undefined) {
            return res.status(400).json({
                message: "Class name or academic year is required"
            });
        }

        const updates = {};
        if (name !== undefined) {
            if (typeof name !== "string" || !name.trim()) {
                return res.status(400).json({
                    message: "Class name is required"
                });
            }
            updates.name = name.trim();
        }

        if (academicYear !== undefined) {
            if (typeof academicYear !== "string" || !/^[0-9a-fA-F]{24}$/.test(academicYear.trim())) {
                return res.status(400).json({
                    message: "Invalid academic year ID"
                });
            }
            updates.academicYear = academicYear.trim();
        }

        const updatedClass = await runAuditedTransaction({
            connection: Class.db,
            mutate: async (session) => {
                let existingClass = await Class.findById(id).session(session);
                if (!existingClass) {
                    throw makeError(404, "Class not found");
                }

                const locked = await Class.acquireReferenceLock(existingClass._id, session);
                if (!locked) {
                    throw makeError(404, "Class not found");
                }

                existingClass = await Class.findById(id).session(session);
                if (!existingClass) {
                    throw makeError(404, "Class not found");
                }

                const targetName = updates.name !== undefined ? updates.name : existingClass.name;
                const targetAcademicYear = updates.academicYear !== undefined
                    ? updates.academicYear
                    : existingClass.academicYear;

                const isYearChanging = updates.academicYear !== undefined &&
                    String(existingClass.academicYear) !== String(updates.academicYear);

                if (isYearChanging) {
                    const existingSection = await Section.findOne({ class: existingClass._id }).session(session);
                    if (existingSection) {
                        throw makeError(409, "Cannot change academic year of a class that has sections or students assigned to it");
                    }

                    const existingStudent = await Student.findOne({ class: existingClass._id }).session(session);
                    if (existingStudent) {
                        throw makeError(409, "Cannot change academic year of a class that has sections or students assigned to it");
                    }

                    const targetYear = await AcademicYear.findById(updates.academicYear).session(session);
                    if (!targetYear) {
                        throw makeError(404, "Academic year not found");
                    }

                    const yearLocked = await AcademicYear.acquireReferenceLock(targetYear._id, session);
                    if (!yearLocked) {
                        throw makeError(404, "Academic year not found");
                    }
                }

                const duplicateClass = await Class.findOne({
                    name: targetName,
                    academicYear: targetAcademicYear,
                    _id: { $ne: existingClass._id }
                }).session(session);

                if (duplicateClass) {
                    throw makeError(409, "This class already exists for that academic year");
                }

                const savedClass = await Class.findByIdAndUpdate(
                    existingClass._id,
                    updates,
                    { new: true, runValidators: true, session }
                );

                if (!savedClass) {
                    throw makeError(404, "Class not found");
                }

                return savedClass;
            },
            auditEvent: (savedClass) => ({
                actor: req.user._id,
                action: "class.update",
                targetType: "Class",
                targetId: savedClass._id,
                outcome: "success"
            })
        });
        req.auditRecorded = true;

        try {
            const populatedClass = await Class.findById(updatedClass._id)
                .populate("academicYear", "name startDate endDate isCurrent")
                .populate("createdBy", "name");

            if (populatedClass) {
                return res.status(200).json(populatedClass);
            }
        } catch (responseError) {
            console.error("Class was updated, but its populated response could not be loaded:", responseError.message);
        }

        return res.status(200).json({
            ...updatedClass.toObject(),
            responseWarning: "Class was updated, but populated related details could not be loaded."
        });
    } catch (error) {
        if (isTransactionUnsupported(error)) {
            return res.status(503).json({
                message: "Updating a class safely requires MongoDB transaction support (a replica set)."
            });
        }
        if (isKnownUncommittedTransactionConflict(error)) {
            return res.status(409).json({
                message: "The class changed during update. Please retry the request."
            });
        }
        if (error.statusCode === 404 || error.statusCode === 409) {
            return res.status(error.statusCode).json({
                message: error.message
            });
        }
        if (error.name === "ValidationError" || error.name === "CastError") {
            return res.status(400).json({
                message: "Invalid class or academic year ID"
            });
        }
        if (error.code === 11000) {
            return res.status(409).json({
                message: "This class already exists for that academic year"
            });
        }
        return next(error);
    }
};

const deleteClass = async (req, res, next) => {
    try {
        const { id } = req.params;

        // Validate the class ID
        if (!/^[0-9a-fA-F]{24}$/.test(id)) {
            return res.status(400).json({
                message: "Invalid class ID"
            });
        }

        await runAuditedTransaction({
            connection: Class.db,
            mutate: async (session) => {
            let existingClass = await Class.findById(id).session(session);
            if (!existingClass) {
                throw makeError(404, "Class not found");
            }

            const locked = await Class.acquireReferenceLock(existingClass._id, session);
            if (!locked) {
                throw makeError(404, "Class not found");
            }

            // Reference checks run after the shared Class-document write and
            // inside this transaction, so coordinated creators cannot race it.
            existingClass = await Class.findById(id).session(session);
            if (!existingClass) {
                throw makeError(404, "Class not found");
            }

            const existingSection = await Section.findOne({ class: existingClass._id }).session(session);
            if (existingSection) {
                throw makeError(409, "Cannot delete this class because it still has sections");
            }

            const existingStudent = await Student.findOne({ class: existingClass._id }).session(session);
            if (existingStudent) {
                throw makeError(409, "Cannot delete this class because students are still assigned to it");
            }

            const deletion = await Class.deleteOne({ _id: existingClass._id }, { session });
            if (deletion.deletedCount !== 1) {
                throw makeError(409, "Class changed during deletion; no record was deleted");
            }
            return existingClass._id;
            },
            auditEvent: (deletedClassId) => ({
                actor: req.user._id,
                action: "class.delete",
                targetType: "Class",
                targetId: deletedClassId,
                outcome: "success"
            })
        });
        req.auditRecorded = true;

        return res.status(200).json({
            message: "Class deleted successfully"
        });
    } catch (error) {
        if (isTransactionUnsupported(error)) {
            error.statusCode = 503;
            error.message = "Deleting a class safely requires MongoDB transaction support (a replica set).";
        } else if (isKnownUncommittedTransactionConflict(error)) {
            error.statusCode = 409;
            error.message = "The class changed during deletion. Please retry the request.";
        }
        return next(error);
    }
};

module.exports = {
    getAllClasses,
    createClass,
    updateClass,
    deleteClass
};
