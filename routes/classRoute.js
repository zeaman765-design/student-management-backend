
const express = require("express");
const router = express.Router();

const {
    getAllClasses,
    createClass,
    updateClass,
    deleteClass
} = require("../controllers/classController");

const protect = require("../middleware/authMiddleware");
const { requirePermission, auditSuccessfulMutation } = require("../middleware/permissionMiddleware");

// Get all classes — authenticated users
router.get("/", protect, requirePermission("classes:read"), getAllClasses);

// Create a class — administrators only
router.post("/", protect, requirePermission("classes:create"), auditSuccessfulMutation("class.create", "Class")(createClass));

// Update a class — administrators only
router.put("/:id", protect, requirePermission("classes:update"), auditSuccessfulMutation("class.update", "Class")(updateClass));

// Delete a class — administrators only
router.delete("/:id", protect, requirePermission("classes:delete"), auditSuccessfulMutation("class.delete", "Class")(deleteClass));

module.exports = router;
