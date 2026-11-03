const studentModel = require("../models/student");
const Class = require("../models/Class");
const Section = require("../models/Section");
const StudentVerification = require("../models/StudentVerification");
const { buildStudentReadFilter } = require("../services/studentRecordAccess");
const { getValidationErrorMessage } = require("../services/safeErrorMessages");
const {
    runAuditedTransaction,
    TRANSACTION_OUTCOMES,
    getAuditedTransactionOutcome
} = require("../services/auditedTransaction");

const makeError = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const isTransactionUnsupported = (error) => error.codeName === "IllegalOperation" ||
    /transactions are not supported|transaction numbers are only allowed|replica set/i.test(error.message);
const isTransactionConflict = (error) => error.code === 112 || error.codeName === "WriteConflict" ||
    error.hasErrorLabel?.("TransientTransactionError");

const acquireClassLocks = async (classIds, session, requiredClassId) => {
    // Sorting gives concurrent moves between the same two classes one lock order.
    const ids = [...new Set(classIds.filter(Boolean).map((id) => String(id)))].sort();
    for (const id of ids) {
        const classRecord = await Class.findById(id).session(session);
        if (!classRecord) {
            if (requiredClassId && String(requiredClassId) === id) {
                throw makeError(404, "Class not found");
            }
            // Allow an existing legacy student with an already-dangling old ref
            // to be moved; no Class document exists to lock for that old ID.
            continue;
        }

        if (!await Class.acquireReferenceLock(classRecord._id, session)) {
            throw makeError(404, "Class not found");
        }
    }
};

const forwardTransactionError = (error, next, action) => {
    if (isTransactionUnsupported(error)) {
        error.statusCode = 503;
        error.message = `${action} safely requires MongoDB transaction support (a replica set).`;
    } else if (isTransactionConflict(error)) {
        error.statusCode = 409;
        error.message = `A class changed while ${action.toLowerCase()}. Please retry the request.`;
    }
    return next(error);
};

const getReferenceAssignmentUpdate = (update, field) => {
    if (Array.isArray(update)) {
        return { unsupported: true };
    }

    const assignments = [];
    const isReferencePath = (path) => typeof path === "string" &&
        (path === field || path.startsWith(`${field}.`));

    for (const [key, value] of Object.entries(update || {})) {
        if (!key.startsWith("$")) {
            if (isReferencePath(key)) {
                if (key !== field) return { unsupported: true };
                assignments.push({ operator: "direct", value });
            }
            continue;
        }

        if (!value || typeof value !== "object" || Array.isArray(value)) {
            continue;
        }

        for (const [path, operand] of Object.entries(value)) {
            const renameTarget = key === "$rename" && isReferencePath(operand);
            if (!isReferencePath(path) && !renameTarget) continue;
            if (path !== field || renameTarget || !["$set", "$unset"].includes(key)) {
                return { unsupported: true };
            }
            assignments.push({
                operator: key,
                value: key === "$unset" ? null : operand
            });
        }
    }

    if (assignments.length > 1) {
        return { unsupported: true };
    }
    if (assignments.length === 1) {
        return { present: true, value: assignments[0].value };
    }
    return { present: false };
};

const getClassAssignmentUpdate = (update) => getReferenceAssignmentUpdate(update, "class");
const getSectionAssignmentUpdate = (update) => getReferenceAssignmentUpdate(update, "section");

const DEFAULT_SECTION_CAPACITY = 40;

const getEffectiveSectionCapacity = (section) => {
    const capacity = section?.capacity;
    if (typeof capacity === "number" && Number.isInteger(capacity) && capacity >= 1) {
        return capacity;
    }
    return DEFAULT_SECTION_CAPACITY;
};

const isDuplicateKeyError = (error) => Boolean(
    error && (error.code === 11000 || error.codeName === "DuplicateKey")
);

const getDuplicateStudentErrorMessage = (error) => {
    const keyPattern = error?.keyPattern || {};
    const message = error?.message || "";
    if (keyPattern.studentNumber || /studentNumber/i.test(message)) {
        return "A student with this student number already exists";
    }
    if (keyPattern.linkedUser || /linkedUser|student_linked_user_unique/i.test(message)) {
        return "A student is already linked to this user account";
    }
    return "A student with this identifier already exists";
};

// Ordinary student updates may only touch API-editable fields. Identity-link
// metadata (studentNumber, linkedUser, identityVerifiedAt, identityVerifiedBy)
// is managed by dedicated verification flows and is never writable here.
const STUDENT_UPDATE_FIELDS = Object.freeze(["name", "age", "department", "year", "class", "section"]);
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

const pickStudentUpdateFields = (source) => {
    const picked = {};
    if (!isPlainObject(source)) return picked;
    for (const field of STUDENT_UPDATE_FIELDS) {
        if (hasOwn(source, field)) picked[field] = source[field];
    }
    return picked;
};

// Preserve the documented direct/$set/$unset shapes while stripping every
// field outside the allowlist, including protected identity metadata.
const buildStudentUpdate = (body) => {
    const direct = pickStudentUpdateFields(body);
    if (Object.keys(direct).length > 0) return direct;

    const update = {};
    for (const operator of ["$set", "$unset"]) {
        const fields = pickStudentUpdateFields(body && body[operator]);
        if (Object.keys(fields).length > 0) update[operator] = fields;
    }
    return update;
};

const getAllStudents = async (req, res, next) => {
    try {
        const students = await studentModel.find();

        return res.status(200).json(students);

    } catch (error) {
        next(error);
    }
};
const getStudentById = async (req, res, next) => {
    try {
        const studentId = req.params?.id;
        if (!/^[0-9a-fA-F]{24}$/.test(studentId)) {
            return res.status(400).json({
                message: "Invalid student ID"
            });
        }

        const isOwnRead = req.requiredPermission === "students:read:own";
        const filter = buildStudentReadFilter({ studentId, userId: req.user._id, ownOnly: isOwnRead });
        const student = await studentModel.findOne(filter)
            .populate("class", "name")
            .populate("section", "name capacity");

        if (student) {
            return res.status(200).json(student);
        }

        return res.status(404).json({
            message: "Student not found"
        });

    } catch (error) {
        next(error);
    }
};
const createStudent = async (req, res, next) => {
    try {
        const { name, age, department, year, class: classId, section: sectionId } = req.body;
        if (!name || age === undefined || age === null || !department || year === undefined || year === null) {
            return res.status(400).json({
                message: "Name, age, department, and year are required"
            });
        }

        if (age < 15 || age > 100) {
            return res.status(400).json({
                message: "Age must be between 15 and 100"
            });
        }

        if (year < 1 || year > 6) {
            return res.status(400).json({
                message: "Year must be between 1 and 6"
            });
        }

        let newStudent;
        if (classId) {
            newStudent = await runAuditedTransaction({
                connection: studentModel.db,
                mutate: async (session) => {
                    await acquireClassLocks([classId], session, classId);

                    if (sectionId) {
                        const selectedSection = await Section.findById(sectionId).session(session);
                        if (!selectedSection) {
                            throw makeError(404, "Section not found");
                        }
                        if (String(selectedSection.class) !== String(classId)) {
                            throw makeError(400, "The selected section does not belong to the selected class");
                        }
                        // Acquire Section reference lock so deleteSection cannot race this assignment.
                        if (!await Section.acquireReferenceLock(selectedSection._id, session)) {
                            throw makeError(404, "Section not found");
                        }

                        const effectiveCapacity = getEffectiveSectionCapacity(selectedSection);
                        const enrolledCount = await studentModel.countDocuments({ section: selectedSection._id }).session(session);
                        if (enrolledCount >= effectiveCapacity) {
                            throw makeError(409, `The selected section has reached its maximum capacity of ${effectiveCapacity}`);
                        }
                    }

                    [newStudent] = await studentModel.create([{
                        name,
                        age,
                        department,
                        year,
                        class: classId,
                        section: sectionId || null
                    }], { session });
                    return newStudent;
                },
                auditEvent: (createdStudent) => ({
                    actor: req.user._id,
                    action: "student.create",
                    targetType: "Student",
                    targetId: createdStudent._id,
                    outcome: "success"
                })
            });
            req.auditRecorded = true;
        } else {
            // Preserve the prior classless request behavior. A supplied section
            // cannot be assigned without a class.
            if (sectionId) {
                const selectedSection = await Section.findById(sectionId);
                if (!selectedSection) {
                    return res.status(404).json({ message: "Section not found" });
                }
                return res.status(400).json({
                    message: "The selected section does not belong to the selected class"
                });
            }

            newStudent = await runAuditedTransaction({
                connection: studentModel.db,
                mutate: async (session) => {
                    const [createdStudent] = await studentModel.create([{
                        name,
                        age,
                        department,
                        year,
                        class: null,
                        section: null
                    }], { session });
                    return createdStudent;
                },
                auditEvent: (createdStudent) => ({
                    actor: req.user._id,
                    action: "student.create",
                    targetType: "Student",
                    targetId: createdStudent._id,
                    outcome: "success"
                })
            });
            req.auditRecorded = true;
        }

        return res.status(201).json(newStudent);

    } catch (error) {
        if (isTransactionUnsupported(error) || isTransactionConflict(error)) {
            return forwardTransactionError(error, next, "Saving a student's class assignment");
        }
        if (error.statusCode === 404 || error.statusCode === 400 || error.statusCode === 409) {
            return res.status(error.statusCode).json({ message: error.message });
        }
        if (isDuplicateKeyError(error)) {
            return res.status(409).json({
                message: getDuplicateStudentErrorMessage(error)
            });
        }
        if (error.name === "ValidationError") {
            return res.status(400).json({
                message: getValidationErrorMessage(error)
            });
        }

        return next(error);
    }
};

const updateStudent = async (req, res, next) => {
    let classAssignment;
    let sectionAssignment;
    try {
        const studentId = req.params.id;
        if (!/^[0-9a-fA-F]{24}$/.test(studentId)) {
            return res.status(400).json({
                message: "Invalid student ID"
            });
        }

        classAssignment = getClassAssignmentUpdate(req.body);
        sectionAssignment = getSectionAssignmentUpdate(req.body);
        if (classAssignment.unsupported || sectionAssignment.unsupported) {
            return res.status(400).json({
                message: "Only direct, $set, or $unset class and section assignments are supported"
            });
        }

        if (classAssignment.present && classAssignment.value !== null && classAssignment.value !== undefined) {
            const classVal = classAssignment.value;
            const isValidClassId = (typeof classVal === "string" && /^[0-9a-fA-F]{24}$/.test(classVal.trim())) ||
                (classVal && typeof classVal === "object" && typeof classVal.toString === "function" && /^[0-9a-fA-F]{24}$/.test(classVal.toString()));
            if (!isValidClassId) {
                return res.status(400).json({
                    message: "Invalid class ID"
                });
            }
        }

        if (sectionAssignment.present && sectionAssignment.value !== null && sectionAssignment.value !== undefined) {
            const sectionVal = sectionAssignment.value;
            const isValidSectionId = (typeof sectionVal === "string" && /^[0-9a-fA-F]{24}$/.test(sectionVal.trim())) ||
                (sectionVal && typeof sectionVal === "object" && typeof sectionVal.toString === "function" && /^[0-9a-fA-F]{24}$/.test(sectionVal.toString()));
            if (!isValidSectionId) {
                return res.status(400).json({
                    message: "Invalid section ID"
                });
            }
        }

        const studentUpdate = buildStudentUpdate(req.body);
        if (Object.keys(studentUpdate).length === 0) {
            return res.status(400).json({
                message: "No supported student fields to update"
            });
        }

        let updatedStudent;
        if (classAssignment.present || sectionAssignment.present) {
            updatedStudent = await runAuditedTransaction({
                connection: studentModel.db,
                mutate: async (session) => {
                    const existingStudent = await studentModel.findById(studentId).session(session);
                    if (!existingStudent) {
                        throw makeError(404, "Student not found");
                    }

                    const requestedClassId = classAssignment.present
                        ? classAssignment.value
                        : existingStudent.class;
                    await acquireClassLocks(
                        [existingStudent.class, requestedClassId],
                        session,
                        classAssignment.present ? requestedClassId || null : null
                    );

                    const requestedSectionId = sectionAssignment.present
                        ? sectionAssignment.value
                        : existingStudent.section;
                    if (requestedSectionId) {
                        const selectedSection = await Section.findById(requestedSectionId).session(session);
                        if (!selectedSection) {
                            throw makeError(404, "Section not found");
                        }
                        if (!requestedClassId || String(selectedSection.class) !== String(requestedClassId)) {
                            throw makeError(400, "The selected section does not belong to the selected class");
                        }
                        // Acquire Section reference lock so deleteSection cannot race this assignment.
                        if (!await Section.acquireReferenceLock(selectedSection._id, session)) {
                            throw makeError(404, "Section not found");
                        }

                        const isChangingSection = !existingStudent.section ||
                            String(existingStudent.section) !== String(selectedSection._id);
                        if (isChangingSection) {
                            const effectiveCapacity = getEffectiveSectionCapacity(selectedSection);
                            const enrolledCount = await studentModel.countDocuments({ section: selectedSection._id }).session(session);
                            if (enrolledCount >= effectiveCapacity) {
                                throw makeError(409, `The selected section has reached its maximum capacity of ${effectiveCapacity}`);
                            }
                        }
                    }

                    const savedStudent = await studentModel.findByIdAndUpdate(
                        studentId,
                        studentUpdate,
                        { new: true, runValidators: true, session }
                    );
                    if (!savedStudent) {
                        throw makeError(404, "Student not found");
                    }
                    return savedStudent;
                },
                auditEvent: (savedStudent) => ({
                    actor: req.user._id,
                    action: "student.update",
                    targetType: "Student",
                    targetId: savedStudent._id,
                    outcome: "success"
                })
            });
            req.auditRecorded = true;
        } else {
            updatedStudent = await runAuditedTransaction({
                connection: studentModel.db,
                mutate: async (session) => {
                    const savedStudent = await studentModel.findByIdAndUpdate(
                        studentId,
                        studentUpdate,
                        { new: true, runValidators: true, session }
                    );
                    if (!savedStudent) {
                        throw makeError(404, "Student not found");
                    }
                    return savedStudent;
                },
                auditEvent: (savedStudent) => ({
                    actor: req.user._id,
                    action: "student.update",
                    targetType: "Student",
                    targetId: savedStudent._id,
                    outcome: "success"
                })
            });
            req.auditRecorded = true;
        }

        try {
            const query = studentModel.findById(updatedStudent._id);
            if (query && typeof query.populate === "function") {
                const populatedStudent = await query
                    .populate("class", "name")
                    .populate("section", "name capacity");
                if (populatedStudent) {
                    return res.status(200).json(populatedStudent);
                }
            }
        } catch (_) {
            // Populate fallback: return the updated student document directly
        }

        return res.status(200).json(updatedStudent);
    } catch (error) {
        if (isTransactionUnsupported(error) || isTransactionConflict(error)) {
            const action = classAssignment?.present || sectionAssignment?.present
                ? "saving the student's class assignment"
                : "updating the student record";
            return forwardTransactionError(error, next, action);
        }
        if (error.statusCode === 404 || error.statusCode === 400 || error.statusCode === 409) {
            return res.status(error.statusCode).json({ message: error.message });
        }
        if (isDuplicateKeyError(error)) {
            return res.status(409).json({
                message: getDuplicateStudentErrorMessage(error)
            });
        }
        if (error.name === "ValidationError") {
            return res.status(400).json({
                message: getValidationErrorMessage(error)
            });
        }
        if (error.name === "CastError") {
            return res.status(400).json({
                message: "Invalid request data"
            });
        }

        return next(error);
    }
};

const deleteStudent = async (req, res, next) => {
    const studentId = req.params.id;
    if (!/^[0-9a-fA-F]{24}$/.test(studentId)) {
        return res.status(400).json({ message: "Invalid student ID" });
    }
    let deletedStudent;
    try {
        const transactionResult = await runAuditedTransaction({
            connection: studentModel.db,
            mutate: async (session) => {
                const existingStudent = await studentModel.findById(studentId).session(session);
                if (!existingStudent) {
                    throw makeError(404, "Student not found");
                }

                if (existingStudent.linkedUser || existingStudent.identityVerifiedAt || existingStudent.identityVerifiedBy) {
                    throw makeError(409, "Cannot delete student with an active linked user account or verified identity");
                }

                if (existingStudent.section) {
                    const sectionRecord = await Section.findById(existingStudent.section).session(session);
                    if (sectionRecord) {
                        const locked = await Section.acquireReferenceLock(sectionRecord._id, session);
                        if (!locked) {
                            throw makeError(404, "Section not found");
                        }
                    }
                }

                await StudentVerification.deleteMany({ student: existingStudent._id }, { session });

                const record = await studentModel.findByIdAndDelete(existingStudent._id, { session });
                if (!record) throw makeError(404, "Student not found");
                deletedStudent = record;
                return record;
            },
            auditEvent: (record) => ({
                actor: req.user._id,
                action: "student.delete",
                targetType: "Student",
                targetId: record._id,
                outcome: "success"
            })
        });
        deletedStudent = transactionResult;
        req.auditRecorded = true;
        return res.status(200).json({ message: "Student deleted successfully" });
    } catch (error) {
        if (error.statusCode === 400 || error.statusCode === 404 || error.statusCode === 409) {
            return res.status(error.statusCode).json({ message: error.message });
        }
        const outcome = getAuditedTransactionOutcome(error);
        if (outcome === TRANSACTION_OUTCOMES.COMMITTED && deletedStudent) {
            // The helper reports this only when commit succeeded but closing
            // the session failed. The deletion and its audit are committed.
            req.auditRecorded = true;
            return res.status(200).json({ message: "Student deleted successfully" });
        }
        if (outcome === TRANSACTION_OUTCOMES.UNCERTAIN) {
            // A commit error does not prove rollback. Log only the opaque ID so
            // operators can investigate without exposing student details.
            try {
                const mongoose = require("mongoose");
                const safeId = mongoose.isValidObjectId(studentId) ? String(studentId) : "unavailable";
                console.error(`[student deletion] transaction outcome uncertain for record ${safeId}`);
            } catch (_) { /* diagnostics must not change the response */ }
            return res.status(503).json({
                message: "Student deletion outcome could not be confirmed. Check the record before retrying."
            });
        }
        if (isTransactionUnsupported(error)) {
            error.statusCode = 503;
            error.message = "Deleting a student safely requires MongoDB transaction support (a replica set).";
        } else if (isTransactionConflict(error)) {
            error.statusCode = 409;
            error.message = "The student record or assigned section changed during deletion. Please retry the request.";
        }
        return next(error);
    }
};


module.exports = {
    getAllStudents,
    getStudentById,
    createStudent,
    updateStudent,
    deleteStudent,
    getEffectiveSectionCapacity,
    isDuplicateKeyError,
    getDuplicateStudentErrorMessage
};   
