
const express = require("express");
const router = express.Router();

const {
    getAllSections,
    createSection,
    updateSection,
    deleteSection
} = require("../controllers/sectionController");

const protect = require("../middleware/authMiddleware");
const { requirePermission, auditSuccessfulMutation } = require("../middleware/permissionMiddleware");

// Get all sections — authenticated users
router.get("/", protect, requirePermission("sections:read"), getAllSections);

// Create a section — administrators only
router.post("/", protect, requirePermission("sections:create"), auditSuccessfulMutation("section.create", "Section")(createSection));

// Update a section — administrators only
router.put("/:id", protect, requirePermission("sections:update"), auditSuccessfulMutation("section.update", "Section")(updateSection));

// Delete a section — administrators only
router.delete("/:id", protect, requirePermission("sections:delete"), auditSuccessfulMutation("section.delete", "Section")(deleteSection));

module.exports = router;
