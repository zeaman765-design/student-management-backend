const express = require("express");
const protect = require("../middleware/authMiddleware");
const { requirePermission, auditSuccessfulMutation } = require("../middleware/permissionMiddleware");
const { getAllPrograms, createProgram } = require("../controllers/programController");

const router = express.Router();
router.get("/", protect, requirePermission("programs:read"), getAllPrograms);
router.post("/", protect, requirePermission("programs:create"), auditSuccessfulMutation("program.create", "Program")(createProgram));

module.exports = router;
