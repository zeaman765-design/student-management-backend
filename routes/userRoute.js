const express = require("express");

const protect = require("../middleware/authMiddleware");
const adminOnly = require("../middleware/adminMiddleware");
const upload = require("../middleware/uploadMiddleware");

const {
    getProfile,
    getAllUsers,
    deleteUser,
    updateUserRole
} = require("../controllers/userController");

const router = express.Router();

router.get("/profile", protect, getProfile);

router.get("/admin", protect, adminOnly, getAllUsers);

router.post("/upload", protect, upload.single("file"), (req, res) => {
    res.json({
        message: "File uploaded successfully",
        file: req.file
    });
});

router.delete("/:id", protect, adminOnly, deleteUser);

router.put("/:id/role", protect, adminOnly, updateUserRole);



module.exports = router;