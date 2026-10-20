const AcademicYear = require("../models/AcademicYear");
const Class = require("../models/Class");
const {
    runAuditedTransaction,
    TRANSACTION_OUTCOMES,
    getAuditedTransactionOutcome
} = require("../services/auditedTransaction");
const { getValidationErrorMessage } = require("../services/safeErrorMessages");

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

const withSession = (query, session) => session ? query.session(session) : query;

const getCurrentYearState = async (session) => ({
    total: await withSession(AcademicYear.countDocuments(), session),
    current: await withSession(AcademicYear.countDocuments({ isCurrent: true }), session)
});

const academicYearWriteError = async ({ allowInitialSelection = false, session } = {}) => {
    if (!AcademicYear.nameIndexReady) {
        return "The safe academic-year name index is unavailable; academic-year changes are paused.";
    }
    if (!AcademicYear.currentYearIndexReady) {
        return "The safe current-year index is unavailable; academic-year changes are paused.";
    }

    const state = await getCurrentYearState(session);
    if (state.current > 1) {
        return "Multiple academic years are marked current. Resolve this existing data conflict before changing academic years.";
    }
    if (state.total > 0 && state.current === 0 && !allowInitialSelection) {
        return "Academic years exist but none is current. Mark one current before making other changes.";
    }
    return null;
};

const hasNormalizedAcademicYearName = async (name, excludeId, session) => {
    const pipeline = [];
    if (excludeId) pipeline.push({ $match: { _id: { $ne: excludeId } } });
    pipeline.push(
        { $match: { $expr: { $eq: [{ $type: "$name" }, "string"] } } },
        { $addFields: { __normalizedName: { $trim: { input: "$name" } } } },
        { $match: { __normalizedName: name.trim() } },
        { $limit: 1 }
    );
    return (await withSession(AcademicYear.aggregate(pipeline), session)).length > 0;
};

const getAllAcademicYears = async (req, res, next) => {
    try {
        const academicYears = await AcademicYear.find().sort({ startDate: -1 });
        return res.status(200).json(academicYears);
    } catch (error) {
        return next(error);
    }
};

const getAcademicYearById = async (req, res, next) => {
    try {
        const academicYear = await AcademicYear.findById(req.params.id);
        if (!academicYear) {
            return res.status(404).json({ message: "Academic year not found" });
        }
        return res.status(200).json(academicYear);
    } catch (error) {
        if (error.name === "CastError") {
            return res.status(400).json({ message: "Invalid academic year ID" });
        }
        return next(error);
    }
};

const parseDates = (startDate, endDate) => {
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    if (typeof startDate !== "string" || typeof endDate !== "string" ||
        !datePattern.test(startDate) || !datePattern.test(endDate)) {
        return { error: "Dates must use YYYY-MM-DD format" };
    }

    const start = new Date(`${startDate}T00:00:00.000Z`);
    const end = new Date(`${endDate}T00:00:00.000Z`);
    const valid = (source, date) => !Number.isNaN(date.getTime()) &&
        date.toISOString().slice(0, 10) === source;

    if (!valid(startDate, start) || !valid(endDate, end)) {
        return { error: "Please provide real calendar dates" };
    }
    if (start >= end) {
        return { error: "End date must be after start date" };
    }
    return { start, end };
};

const switchCurrentYear = async ({ targetId, newYearData, updates = {}, actorId, auditAction }) => {
    try {
        return await runAuditedTransaction({
            connection: AcademicYear.db,
            mutate: async (session) => {
            const writeError = await academicYearWriteError({ allowInitialSelection: true, session });
            if (writeError) throw makeError(409, writeError);
            if (newYearData) {
                if (await hasNormalizedAcademicYearName(newYearData.name, undefined, session)) {
                    throw makeError(409, "This academic year already exists");
                }
                const [created] = await AcademicYear.create(
                    [{ ...newYearData, isCurrent: false }],
                    { session }
                );
                targetId = created._id;
            }

            if (updates.name && await hasNormalizedAcademicYearName(updates.name, targetId, session)) {
                throw makeError(409, "This academic year already exists");
            }

            await AcademicYear.updateMany(
                { isCurrent: true },
                { $set: { isCurrent: false } },
                { session }
            );
            const result = await AcademicYear.findByIdAndUpdate(
                targetId,
                { $set: { ...updates, isCurrent: true } },
                { new: true, runValidators: true, session }
            );
            if (!result) {
                throw makeError(404, "Academic year no longer exists; current year was not changed.");
            }
            return result;
            },
            auditEvent: (result) => ({
                actor: actorId,
                action: auditAction,
                targetType: "AcademicYear",
                targetId: result._id,
                outcome: "success"
            })
        });
    } catch (error) {
        if (isTransactionUnsupported(error)) {
            error.statusCode = 503;
            error.message = "Changing the current academic year requires MongoDB transaction support (a replica set).";
        } else if (isKnownUncommittedTransactionConflict(error)) {
            error.statusCode = 409;
            error.message = "The academic year changed during this request. Please retry the request.";
        }
        throw error;
    }
};

const createAcademicYear = async (req, res, next) => {
    try {
        const { name, startDate, endDate } = req.body;
        if (typeof name !== "string" || !name.trim() || !startDate || !endDate) {
            return res.status(400).json({ message: "Name, start date, and end date are required" });
        }

        const parsed = parseDates(startDate, endDate);
        if (parsed.error) {
            return res.status(400).json({ message: parsed.error });
        }
        const data = {
            name: name.trim(),
            startDate: parsed.start,
            endDate: parsed.end
        };
        const academicYear = await runAuditedTransaction({
            connection: AcademicYear.db,
            mutate: async (session) => {
                const transactionWriteError = await academicYearWriteError({
                    allowInitialSelection: req.body.isCurrent === true,
                    session
                });
                if (transactionWriteError) throw makeError(409, transactionWriteError);
                if (await hasNormalizedAcademicYearName(data.name, undefined, session)) {
                    throw makeError(409, "This academic year already exists");
                }
                const state = await getCurrentYearState(session);
                const makeCurrent = state.total === 0 || req.body.isCurrent === true;
                if (makeCurrent && state.total > 0) {
                    await AcademicYear.updateMany(
                        { isCurrent: true },
                        { $set: { isCurrent: false } },
                        { session }
                    );
                }
                const [createdYear] = await AcademicYear.create(
                    [{ ...data, isCurrent: makeCurrent }],
                    { session }
                );
                return createdYear;
            },
            auditEvent: (createdYear) => ({
                actor: req.user._id,
                action: "academic-year.create",
                targetType: "AcademicYear",
                targetId: createdYear._id,
                outcome: "success"
            })
        });
        req.auditRecorded = true;
        return res.status(201).json(academicYear);
    } catch (error) {
        if (isKnownUncommittedTransactionConflict(error)) {
            return res.status(409).json({
                message: "The academic year changed during creation. Please retry the request."
            });
        }
        if (error.statusCode === 409) {
            return res.status(409).json({ message: error.message });
        }
        if (isTransactionUnsupported(error)) {
            return res.status(503).json({ message: "Creating an academic year safely requires MongoDB transaction support (a replica set)." });
        }
        if (error.code === 11000) {
            return res.status(409).json({ message: "Academic year name already exists or another year is current" });
        }
        if (error.name === "ValidationError") {
            return res.status(400).json({ message: getValidationErrorMessage(error) });
        }
        return next(error);
    }
};

const updateAcademicYear = async (req, res, next) => {
    try {
        const existingYear = await AcademicYear.findById(req.params.id);
        if (!existingYear) {
            return res.status(404).json({ message: "Academic year not found" });
        }

        const updates = {};
        const { name, startDate, endDate, isCurrent } = req.body;
        if (name !== undefined) {
            if (typeof name !== "string" || !name.trim()) {
                return res.status(400).json({ message: "Academic year name is required" });
            }
            updates.name = name.trim();
        }

        if (startDate !== undefined || endDate !== undefined) {
            const start = startDate === undefined
                ? existingYear.startDate.toISOString().slice(0, 10)
                : startDate;
            const end = endDate === undefined
                ? existingYear.endDate.toISOString().slice(0, 10)
                : endDate;
            const parsed = parseDates(start, end);
            if (parsed.error) {
                return res.status(400).json({ message: parsed.error });
            }
            updates.startDate = parsed.start;
            updates.endDate = parsed.end;
        }

        if (isCurrent !== undefined && typeof isCurrent !== "boolean") {
            return res.status(400).json({ message: "isCurrent must be true or false" });
        }

        if (existingYear.isCurrent && isCurrent === false) {
            return res.status(409).json({
                message: "The current year cannot be unset. Select a replacement current year in the same request."
            });
        }

        if (isCurrent === true) {
            const academicYear = await switchCurrentYear({
                targetId: existingYear._id,
                updates,
                actorId: req.user._id,
                auditAction: "academic-year.update"
            });
            req.auditRecorded = true;
            return res.status(200).json(academicYear);
        }

        const academicYear = await runAuditedTransaction({
            connection: AcademicYear.db,
            mutate: async (session) => {
                const currentYear = await AcademicYear.findById(existingYear._id).session(session);
                if (!currentYear) throw makeError(404, "Academic year not found");
                const transactionWriteError = await academicYearWriteError({ session });
                if (transactionWriteError) throw makeError(409, transactionWriteError);
                if (updates.name && await hasNormalizedAcademicYearName(updates.name, currentYear._id, session)) {
                    throw makeError(409, "This academic year already exists");
                }
                const updatedYear = await AcademicYear.findByIdAndUpdate(
                    currentYear._id,
                    updates,
                    { new: true, runValidators: true, session }
                );
                if (!updatedYear) throw makeError(404, "Academic year not found");
                return updatedYear;
            },
            auditEvent: (updatedYear) => ({
                actor: req.user._id,
                action: "academic-year.update",
                targetType: "AcademicYear",
                targetId: updatedYear._id,
                outcome: "success"
            })
        });
        req.auditRecorded = true;
        return res.status(200).json(academicYear);
    } catch (error) {
        if (isKnownUncommittedTransactionConflict(error)) {
            return res.status(409).json({
                message: "The academic year changed during this request. Please retry the request."
            });
        }
        if (error.statusCode === 404 || error.statusCode === 409) {
            return res.status(error.statusCode).json({ message: error.message });
        }
        if (isTransactionUnsupported(error)) {
            return res.status(503).json({ message: "Updating an academic year safely requires MongoDB transaction support (a replica set)." });
        }
        if (error.code === 11000) {
            return res.status(409).json({ message: "Academic year name already exists or another year is current" });
        }
        if (error.name === "ValidationError" || error.name === "CastError") {
            return res.status(400).json({ message: "Invalid academic year data or ID" });
        }
        return next(error);
    }
};

const deleteAcademicYear = async (req, res, next) => {
    try {
        const writeError = await academicYearWriteError();
        if (writeError) {
            return res.status(409).json({ message: writeError });
        }
        await runAuditedTransaction({
            connection: AcademicYear.db,
            mutate: async (session) => {
            let academicYear = await AcademicYear.findById(req.params.id).session(session);
            if (!academicYear) {
                throw makeError(404, "Academic year not found");
            }

            const locked = await AcademicYear.acquireReferenceLock(academicYear._id, session);
            if (!locked) {
                throw makeError(404, "Academic year not found");
            }

            // Re-read after acquiring the transactional coordination write.
            academicYear = await AcademicYear.findById(req.params.id).session(session);
            const state = {
                total: await AcademicYear.countDocuments().session(session),
                current: await AcademicYear.countDocuments({ isCurrent: true }).session(session)
            };
            if (!academicYear) {
                throw makeError(404, "Academic year not found");
            }
            if (academicYear.isCurrent || state.current === 0 || state.total <= 1) {
                throw makeError(409, "The current or only academic year cannot be deleted; configure a replacement first.");
            }

            const linkedClass = await Class.findOne({ academicYear: academicYear._id }).session(session);
            if (linkedClass) {
                throw makeError(409, "This academic year is still referenced by a class and cannot be deleted.");
            }

            const deletion = await AcademicYear.deleteOne(
                { _id: academicYear._id, isCurrent: { $ne: true } },
                { session }
            );
            if (deletion.deletedCount !== 1) {
                throw makeError(409, "Academic year changed during deletion; no record was deleted.");
            }
            return academicYear._id;
            },
            auditEvent: (academicYearId) => ({
                actor: req.user._id,
                action: "academic-year.delete",
                targetType: "AcademicYear",
                targetId: academicYearId,
                outcome: "success"
            })
        });
        req.auditRecorded = true;
        return res.status(200).json({ message: "Academic year deleted successfully" });
    } catch (error) {
        if (isTransactionUnsupported(error)) {
            error.statusCode = 503;
            error.message = "Deleting an academic year safely requires MongoDB transaction support (a replica set).";
        } else if (isKnownUncommittedTransactionConflict(error)) {
            error.statusCode = 409;
            error.message = "The academic year changed during deletion. Please retry the request.";
        }
        if (error.name === "CastError") {
            return res.status(400).json({ message: "Invalid academic year ID" });
        }
        return next(error);
    }
};

module.exports = {
    getAcademicYearById,
    getAllAcademicYears,
    createAcademicYear,
    updateAcademicYear,
    deleteAcademicYear
};
