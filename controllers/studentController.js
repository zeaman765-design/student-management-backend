const studentModel = require("../models/student");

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
        const student = await studentModel.findById(req.params.id);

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
        const { name, age, department, year } = req.body;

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

        const newStudent = new studentModel({
            name,
            age,
            department,
            year
        });

        await newStudent.save();

        return res.status(201).json(newStudent);

    } catch (error) {
        if (error.name === "ValidationError") {
            const firstError = Object.values(error.errors)[0];

            return res.status(400).json({
                message: firstError.message
            });
        }

       next(error);
    }
};

const updateStudent = async (req, res, next) => {
    try {
        const studentId = req.params.id;
        const updatedStudent = await studentModel.findByIdAndUpdate(
            studentId,
            req.body,
            {
                new: true,
                runValidators: true
            }
        );

        if (updatedStudent) {
            return res.status(200).json(updatedStudent);
        } else {
            return res.status(404).json({ message: 'Student not found' });
        }
    } catch (error) {
        if (error.name === "ValidationError") {
            const firstError = Object.values(error.errors)[0];

            return res.status(400).json({
                message: firstError.message
            });
        }

        next(error);
    }
};

const deleteStudent = async (req, res, next) => {
    try {
        const studentId = req.params.id;
        const deletedStudent = await studentModel.findByIdAndDelete(studentId);
        if (deletedStudent) {
            return res.status(200).json({ message: 'Student deleted successfully' });
        } else {
            return res.status(404).json({ message: 'Student not found' });
        }
    } catch (error) {
        next(error);
    }
};


module.exports = {
    getAllStudents,
    getStudentById,
    createStudent,
    updateStudent,
    deleteStudent
};   
