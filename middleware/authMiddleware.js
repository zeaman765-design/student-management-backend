const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const User = require("../models/User");

const createProtect = ({ UserModel = User, jwtModule = jwt, secret = () => process.env.JWT_SECRET } = {}) => async (req, res, next) => {
    let decoded;
    try {
        const authHeader = req.headers.authorization;

        if (typeof authHeader !== "string" || !/^Bearer\s+\S+$/i.test(authHeader)) {
            return res.status(401).json({
                message: "Authentication required"
            });
        }

        const token = authHeader.split(/\s+/)[1];
        decoded = jwtModule.verify(token, secret(), { algorithms: ["HS256"] });
        if (!decoded || typeof decoded.userId !== "string" || !decoded.userId ||
            !mongoose.isValidObjectId(decoded.userId) || !Number.isInteger(decoded.authorizationVersion)) {
            return res.status(401).json({ message: "Invalid token" });
        }
    } catch (error) {
        return res.status(401).json({
            message: "Invalid or expired token"
        });
    }
    let user;
    try {
        user = await UserModel.findById(decoded.userId).select("name email role disabledAt authorizationVersion");
    } catch (_) {
        return res.status(503).json({ message: "Authentication is temporarily unavailable" });
    }
    if (!user || user.disabledAt) return res.status(401).json({ message: "Invalid or disabled account" });
    const currentVersion = Number.isInteger(user.authorizationVersion) ? user.authorizationVersion : 0;
    if (decoded.authorizationVersion !== currentVersion) return res.status(401).json({ message: "Invalid or expired token" });
    req.user = { _id: user._id, userId: String(user._id), email: user.email, name: user.name };
    return next();
};

const protect = createProtect();
protect.createProtect = createProtect;
module.exports = protect;
