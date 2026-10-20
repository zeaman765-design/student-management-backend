const express = require("express");
const protect = require("../middleware/authMiddleware");
const { requirePermission, auditSuccessfulMutation } = require("../middleware/permissionMiddleware");
const {
    getAllOrganizationalUnits,
    createOrganizationalUnit
} = require("../controllers/organizationalUnitController");

const router = express.Router();
router.get("/", protect, requirePermission("organizational_units:read"), getAllOrganizationalUnits);
router.post("/", protect, requirePermission("organizational_units:create"), auditSuccessfulMutation("organizational-unit.create", "OrganizationalUnit")(createOrganizationalUnit));

module.exports = router;
