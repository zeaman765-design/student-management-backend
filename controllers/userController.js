const User = require("../models/User");
const Role = require("../models/Role");
const UserRole = require("../models/UserRole");
const Student = require("../models/student");
const {
    runAuditedTransaction,
    TRANSACTION_OUTCOMES,
    getAuditedTransactionOutcome
} = require("../services/auditedTransaction");

const isTransactionUnsupported = (error) => error.codeName === "IllegalOperation" ||
    /transactions are not supported|transaction numbers are only allowed|replica set/i.test(error.message);

const isTransactionConflict = (error) => Boolean(error) && (
    error.code === 112 ||
    error.codeName === "WriteConflict" ||
    (typeof error.hasErrorLabel === "function" && error.hasErrorLabel("TransientTransactionError"))
);

const withSession = (query, session) => (
    session && query && typeof query.session === "function" ? query.session(session) : query
);

const getAuthenticatedUserId = (req) => req.user?.userId || req.user?._id;

// Public user responses expose only the fields the profile/dashboard contract
// consumes. Security metadata (authorizationVersion, disabledAt), Mongoose
// internals (__v), timestamps, and password never cross the API boundary.
const toPublicUser = (user) => ({
    _id: user._id,
    name: user.name,
    email: user.email,
    role: user.role
});

const getProfile = async (req, res) => {
    try {
        const userId = getAuthenticatedUserId(req);

        if (!userId) {
            return res.status(401).json({
                message: "Authentication required"
            });
        }

        const user = await User.findById(userId)
            .select("-password");

        if (!user) {
            return res.status(404).json({
                message: "User not found"
            });
        }

        res.json({
            message: "Profile retrieved successfully",
            user: toPublicUser(user)
        });

    } catch (error) {
        res.status(500).json({
            message: "Failed to get profile"
        });
    }
};

const getAllUsers = async (req, res) => {
    try {
        const users = await User.find()
            .select("-password");

        res.json({
            message: "Users retrieved successfully",
            users: users.map(toPublicUser)
        });

    } catch (error) {
        res.status(500).json({
            message: "Failed to get users"
        });
    }
};

const deleteUser = async (req, res) => {
    try {
        const { id } = req.params;
        const actorId = getAuthenticatedUserId(req);

        if (!id) {
            return res.status(400).json({
                message: "User ID is required"
            });
        }

        if (!actorId) {
            return res.status(401).json({ message: "Authentication required" });
        }

        if (String(actorId) === String(id)) {
            return res.status(403).json({ message: "You cannot delete your own account" });
        }

        const user = await runAuditedTransaction({
            connection: User.db,
            mutate: async (session) => {
                const locked = await User.acquireReferenceLock(id, session);
                if (!locked) {
                    throw Object.assign(new Error("User not found"), { statusCode: 404 });
                }

                const targetUser = await withSession(
                    User.findById(id).select("_id disabledAt"),
                    session
                ).lean();
                if (!targetUser) {
                    throw Object.assign(new Error("User not found"), { statusCode: 404 });
                }

                const linkedStudent = await withSession(
                    Student.findOne({ linkedUser: targetUser._id }),
                    session
                ).select("_id").lean();
                if (linkedStudent) {
                    throw Object.assign(
                        new Error("Cannot delete user with an active linked student profile; unlink or resolve the student record first"),
                        { statusCode: 409 }
                    );
                }

                // Use the RBAC assignment and active role definition, not the
                // legacy User.role label, to identify a system administrator.
                const targetAssignments = await withSession(
                    UserRole.find({ user: targetUser._id, status: "assigned" }).select("role"),
                    session
                ).lean();
                const roleIds = [...new Set(targetAssignments.map((assignment) => String(assignment.role)))];
                let adminRole = null;

                if (roleIds.length) {
                    adminRole = await withSession(
                        Role.findOne({ _id: { $in: roleIds }, key: "system_admin", active: true }),
                        session
                    ).lean();
                }

                const nonAdminAssignments = targetAssignments.filter(
                    (assignment) => !adminRole || String(assignment.role) !== String(adminRole._id)
                );
                if (nonAdminAssignments.length > 0) {
                    throw Object.assign(
                        new Error("Cannot delete user with active role assignments; revoke all assigned roles first"),
                        { statusCode: 409 }
                    );
                }

                if (adminRole && !targetUser.disabledAt) {
                    // Every active-admin deletion writes this shared Role
                    // document. Concurrent deletions therefore conflict in
                    // MongoDB instead of both passing a count check.
                    await Role.updateOne(
                        { _id: adminRole._id, active: true },
                        { $currentDate: { updatedAt: true } },
                        { session }
                    );

                    const adminAssignments = await withSession(
                        UserRole.find({ role: adminRole._id, status: "assigned" }).select("user"),
                        session
                    ).lean();
                    const adminUserIds = [...new Set(
                        adminAssignments.map((assignment) => String(assignment.user))
                    )];
                    const activeAdminCount = adminUserIds.length
                        ? await withSession(
                            User.countDocuments({
                                _id: { $in: adminUserIds },
                                disabledAt: null
                            }),
                            session
                        )
                        : 0;

                    if (activeAdminCount <= 1) {
                        throw Object.assign(
                            new Error("Cannot delete the last active system administrator"),
                            { statusCode: 409 }
                        );
                    }
                }

                if (targetAssignments.length > 0) {
                    await UserRole.updateMany(
                        { user: targetUser._id, status: "assigned" },
                        {
                            $set: {
                                status: "revoked",
                                revokedAt: new Date(),
                                revokedBy: actorId,
                                revocationReason: "manual_review"
                            }
                        },
                        { session }
                    );
                }

                const deletedUser = await User.findByIdAndDelete(id, { session });
                if (!deletedUser) {
                    throw Object.assign(new Error("User not found"), { statusCode: 404 });
                }
                return deletedUser;
            },
            auditEvent: (deletedUser) => ({
                actor: req.user._id,
                action: "user.delete",
                targetType: "User",
                targetId: deletedUser._id,
                outcome: "success"
            })
        });
        req.auditRecorded = true;

        return res.json({
            message: "User deleted successfully"
        });

    } catch (error) {
        if (getAuditedTransactionOutcome(error) === TRANSACTION_OUTCOMES.UNCERTAIN) {
            return res.status(503).json({ message: "The operation outcome could not be confirmed. Check the record before retrying." });
        }
        if (error.statusCode === 404) {
            return res.status(404).json({ message: "User not found" });
        }
        if (error.statusCode === 409) {
            return res.status(409).json({ message: error.message });
        }
        if (isTransactionConflict(error)) {
            return res.status(409).json({ message: "The administrator state changed. Retry the request." });
        }
        if (isTransactionUnsupported(error)) {
            return res.status(503).json({ message: "Deleting a user safely requires MongoDB transaction support (a replica set)." });
        }
        res.status(500).json({
            message: "Failed to delete user"
        });
    }
};

const updateUserRole = async (req, res) => {
    try {
        const { role } = req.body;

        if (!["user", "admin"].includes(role)) {
            return res.status(400).json({
                message: "Role must be user or admin"
            });
        }

        if (String(getAuthenticatedUserId(req)) === String(req.params.id) && role === "admin") {
            return res.status(403).json({ message: "You cannot change your own legacy role label to admin" });
        }

        const user = await runAuditedTransaction({
            connection: User.db,
            mutate: async (session) => {
                const updatedUser = await User.findByIdAndUpdate(
                    req.params.id,
                    { role },
                    { new: true, session }
                ).select("-password");
                if (!updatedUser) {
                    throw Object.assign(new Error("User not found"), { statusCode: 404 });
                }
                return updatedUser;
            },
            auditEvent: (updatedUser) => ({
                actor: req.user._id,
                action: "user.legacy-role-label.update",
                targetType: "User",
                targetId: updatedUser._id,
                outcome: "success"
            })
        });
        req.auditRecorded = true;

        return res.json({
            message: "User role updated successfully",
            user
        });

    } catch (error) {
        if (getAuditedTransactionOutcome(error) === TRANSACTION_OUTCOMES.UNCERTAIN) {
            return res.status(503).json({ message: "The operation outcome could not be confirmed. Check the record before retrying." });
        }
        if (error.statusCode === 404) {
            return res.status(404).json({ message: "User not found" });
        }
        if (isTransactionUnsupported(error)) {
            return res.status(503).json({ message: "Updating the legacy role label safely requires MongoDB transaction support (a replica set)." });
        }
        res.status(500).json({
            message: "Failed to update user role"
        });
    }
};

module.exports = { getProfile, getAllUsers, deleteUser, updateUserRole };
