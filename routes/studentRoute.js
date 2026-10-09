const express = require("express");

const protect = require("../middleware/authMiddleware");

const adminOnly = require("../middleware/adminMiddleware");

const {
    getAllStudents,
    getStudentById,
    createStudent,
    updateStudent,
    deleteStudent
} = require("../controllers/studentController");

const router = express.Router();

router.get("/", protect, getAllStudents);

router.get("/:id", protect, getStudentById);

router.post("/", protect, adminOnly, createStudent);

router.put("/:id", protect, adminOnly, updateStudent);

router.delete("/:id", protect, adminOnly, deleteStudent);

module.exports = router;