const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const User = require("../models/User");
const { resolvePublicRegistration } = require("../config/runtimeConfig");

// bcrypt only considers the first 72 bytes of a password, so anything longer
// would be silently truncated (two different passwords could authenticate the
// same account). Reject rather than truncate.
const BCRYPT_MAX_PASSWORD_BYTES = 72;
const MIN_PASSWORD_LENGTH = 8;
const MAX_NAME_LENGTH = 100;
const MAX_EMAIL_LENGTH = 254;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const getBody = (req) => (req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {});
const getTrimmedString = (value) => (typeof value === "string" ? value.trim() : "");
const normalizeEmail = (value) => getTrimmedString(value).toLowerCase();

// A missing or malformed stored hash must never turn an authentication failure
// into a 500. Treat it as a failed comparison instead.
const passwordMatches = async (bcryptModule, password, storedHash) => {
    if (typeof storedHash !== "string" || storedHash.length === 0) return false;
    try {
        return await bcryptModule.compare(password, storedHash) === true;
    } catch (_) {
        return false;
    }
};

const createAuthControllers = ({
    UserModel = User,
    bcryptModule = bcrypt,
    jwtModule = jwt,
    secret = () => process.env.JWT_SECRET,
    isRegistrationEnabled = () => resolvePublicRegistration(process.env)
} = {}) => {
    const register = async (req, res) => {
        try {
            let registrationOpen = false;
            try {
                registrationOpen = typeof isRegistrationEnabled === "function"
                    ? isRegistrationEnabled() === true
                    : isRegistrationEnabled === true;
            } catch (_) {
                registrationOpen = false;
            }
            if (!registrationOpen) {
                return res.status(403).json({
                    message: "Account creation is unavailable. Please contact your ASTU administrator."
                });
            }

            const body = getBody(req);
            const name = getTrimmedString(body.name);
            const password = typeof body.password === "string" ? body.password : "";
            const email = normalizeEmail(body.email);
            if (!name || !email || !password) return res.status(400).json({ message: "Name, email, and password are required" });
            if (password.length < MIN_PASSWORD_LENGTH) return res.status(400).json({ message: "Password must be at least 8 characters" });
            if (Buffer.byteLength(password, "utf8") > BCRYPT_MAX_PASSWORD_BYTES) return res.status(400).json({ message: "Password must be at most 72 bytes" });
            if (email.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(email)) return res.status(400).json({ message: "Please provide a valid email" });
            if (name.length < 2) return res.status(400).json({ message: "Name must be at least 2 characters" });
            if (name.length > MAX_NAME_LENGTH) return res.status(400).json({ message: "Name must be at most 100 characters" });
            if (await UserModel.findOne({ email })) return res.status(400).json({ message: "User already exists" });

            const hashedPassword = await bcryptModule.hash(password, 10);
            // Public registration always creates a legacy ordinary account. The
            // submitted role is deliberately never read or copied.
            const newUser = await UserModel.create({ name, email, password: hashedPassword, role: "user" });
            return res.status(201).json({
                message: "User registered successfully",
                user: { id: newUser._id, name: newUser.name, email: newUser.email, role: "user" }
            });
        } catch (error) {
            if (error && error.code === 11000) return res.status(400).json({ message: "Email already exists" });
            return res.status(500).json({ message: "Error registering user" });
        }
    };

    const login = async (req, res) => {
        try {
            const body = getBody(req);
            const email = normalizeEmail(body.email);
            const password = typeof body.password === "string" ? body.password : "";
            if (!email || !password) return res.status(400).json({ message: "Email and password are required" });
            if (email.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(email)) return res.status(400).json({ message: "Please provide a valid email" });
            const user = await UserModel.findOne({ email });
            const isValidPassword = user ? await passwordMatches(bcryptModule, password, user.password) : false;
            if (!user || !isValidPassword || user.disabledAt) {
                return res.status(401).json({ message: "Invalid email or password" });
            }
            const token = jwtModule.sign({
                userId: user._id,
                email: user.email,
                role: user.role || "user", // compatibility claim only; never used for authorization
                authorizationVersion: Number.isInteger(user.authorizationVersion) ? user.authorizationVersion : 0
            }, secret(), { algorithm: "HS256", expiresIn: "1h" });
            return res.json({
                message: "Login successful",
                token,
                user: { id: user._id, name: user.name, email: user.email, role: user.role || "user" }
            });
        } catch (_) {
            return res.status(500).json({ message: "Error logging in" });
        }
    };
    const logout = async (req, res) => {
        const userId = req.user && (req.user._id || req.user.userId);
        if (!userId) {
            return res.status(401).json({ message: "Authentication required" });
        }

        try {
            await UserModel.updateOne(
                { _id: userId },
                { $inc: { authorizationVersion: 1 } }
            );
            return res.json({ message: "Logout successful" });
        } catch (_) {
            return res.status(503).json({ message: "Logout could not be completed" });
        }
    };
    return { register, login, logout };
};

const { register, login, logout } = createAuthControllers();
module.exports = { register, login, logout, createAuthControllers };
