
const express = require("express");
const router = express.Router();

const {
    getAllSections,
    createSection
} = require("../controllers/sectionController");

const protect = require("../middleware/authMiddleware");
const { requirePermission, auditSuccessfulMutation } = require("../middleware/permissionMiddleware");

// Get all sections — authenticated users
router.get("/", protect, requirePermission("sections:read"), getAllSections);

// Create a section — administrators only
router.post("/", protect, requirePermission("sections:create"), auditSuccessfulMutation("section.create", "Section")(createSection));

module.exports = router;
