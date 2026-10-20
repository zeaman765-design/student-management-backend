const express = require("express");
const protect = require("../middleware/authMiddleware");
const { requirePermission, auditSuccessfulMutation } = require("../middleware/permissionMiddleware");
const { getAllDepartments, createDepartment } = require("../controllers/departmentController");

const router = express.Router();
router.get("/", protect, requirePermission("departments:read"), getAllDepartments);
router.post("/", protect, requirePermission("departments:create"), auditSuccessfulMutation("department.create", "Department")(createDepartment));

module.exports = router;
