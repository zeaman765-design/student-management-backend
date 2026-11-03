const express = require("express");

const protect = require("../middleware/authMiddleware");

const { requirePermission, requireAnyPermission, auditSuccessfulMutation } = require("../middleware/permissionMiddleware");

const {
    getAllStudents,
    getStudentById,
    createStudent,
    updateStudent,
    deleteStudent
} = require("../controllers/studentController");
const {
    issueChallenge,
    verifyChallenge
} = require("../controllers/studentVerificationController");
const {
    verificationVerifyLimiter,
    verificationChallengeLimiter
} = require("../middleware/ratelimiterMiddlware");

const router = express.Router();

// Domain-gated verification endpoints behind protect
router.post("/verification/verify", protect, verificationVerifyLimiter, verifyChallenge);
router.post("/:id/verification/challenge", protect, verificationChallengeLimiter, issueChallenge);

router.get("/", protect, requirePermission("students:read:any"), getAllStudents);

router.get("/:id", protect, requireAnyPermission(["students:read:own", "students:read:any"]), getStudentById);

router.post("/", protect, requirePermission("students:create"), auditSuccessfulMutation("student.create", "Student")(createStudent));

router.put("/:id", protect, requirePermission("students:update"), auditSuccessfulMutation("student.update", "Student")(updateStudent));

router.delete("/:id", protect, requirePermission("students:delete"), auditSuccessfulMutation("student.delete", "Student")(deleteStudent));

module.exports = router;
