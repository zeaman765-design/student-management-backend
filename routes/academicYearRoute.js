
const express = require("express");

const router = express.Router();

const protect = require("../middleware/authMiddleware");
const { requirePermission, auditSuccessfulMutation } = require("../middleware/permissionMiddleware");

const {
    getAllAcademicYears,
    getAcademicYearById,
    createAcademicYear,
    updateAcademicYear,
    deleteAcademicYear
} = require("../controllers/academicYearController");

// All academic year routes require login
router.use(protect);

// View academic years: any logged-in user
router.get("/", requirePermission("academic_years:read"), getAllAcademicYears);
//Read only on academic year by id

router.get("/:id", requirePermission("academic_years:read"), getAcademicYearById);

// Manage academic years: administrators only
router.post("/", requirePermission("academic_years:create"), auditSuccessfulMutation("academic-year.create", "AcademicYear")(createAcademicYear));
router.put("/:id", requirePermission("academic_years:update"), auditSuccessfulMutation("academic-year.update", "AcademicYear")(updateAcademicYear));
router.delete("/:id", requirePermission("academic_years:delete"), auditSuccessfulMutation("academic-year.delete", "AcademicYear")(deleteAcademicYear));

module.exports = router;
