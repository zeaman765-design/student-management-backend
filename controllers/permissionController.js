const { createPermissionService } = require("../services/permissionService");
const { isSecurityAuthorizationReady } = require("../services/securityReadiness");
const { PERMISSIONS } = require("../services/permissionMatrix");

const CANONICAL_PERMISSION_KEYS = new Set(PERMISSIONS.map((permission) => permission.key));
const UNAVAILABLE_MESSAGE = "Authorization is unavailable";

const createPermissionController = ({
    permissionService = createPermissionService({ readiness: isSecurityAuthorizationReady }),
    readiness = isSecurityAuthorizationReady
} = {}) => {
    const getMyPermissions = async (req, res) => {
        res.set("Cache-Control", "no-store");

        if (!req.user || !req.user._id) {
            return res.status(401).json({ message: "Authentication required" });
        }

        if (!readiness()) {
            return res.status(503).json({ message: UNAVAILABLE_MESSAGE });
        }

        try {
            const effective = await permissionService.getEffectivePermissions(req.user._id);
            const keys = effective instanceof Set ? [...effective] : (Array.isArray(effective) ? effective : []);
            const permissions = [...new Set(keys)]
                .filter((key) => typeof key === "string" && CANONICAL_PERMISSION_KEYS.has(key))
                .sort();

            return res.status(200).json({ permissions });
        } catch (_) {
            // Fail closed without exposing resolver internals.
            return res.status(503).json({ message: UNAVAILABLE_MESSAGE });
        }
    };

    return { getMyPermissions };
};

const { getMyPermissions } = createPermissionController();

module.exports = { getMyPermissions, createPermissionController };
