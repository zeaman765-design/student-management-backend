const express = require("express");

const protect = require("../middleware/authMiddleware");
const { requirePermission, auditSuccessfulMutation } = require("../middleware/permissionMiddleware");
const { fileUploadLimiter } = require("../middleware/ratelimiterMiddlware");
const { preparePrivateStaging, receiveSingleUpload } = require("../middleware/uploadMiddleware");
const { uploadFile } = require("../controllers/fileController");

const {
    getProfile,
    getAllUsers,
    deleteUser,
    updateUserRole
} = require("../controllers/userController");

const router = express.Router();

router.get("/profile", protect, getProfile);

router.get("/admin", protect, requirePermission("users:read"), getAllUsers);

router.post("/upload", protect, requirePermission("files:upload:manage"), fileUploadLimiter, preparePrivateStaging,
    receiveSingleUpload, auditSuccessfulMutation("file.upload", "File")(uploadFile));

router.delete("/:id", protect, requirePermission("users:delete"), auditSuccessfulMutation("user.delete", "User")(deleteUser));

router.put("/:id/role", protect, requirePermission("users:legacy-role-label:update"), auditSuccessfulMutation("user.legacy-role-label.update", "User")(updateUserRole));



module.exports = router;
