const { createPermissionService } = require("../services/permissionService");
const { isSecurityAuthorizationReady } = require("../services/securityReadiness");

const permissionService = createPermissionService({ readiness: isSecurityAuthorizationReady });

const requirePermission = (permissionKey) => {
const middleware = async (req, res, next) => {
    if (!req.user || !req.user._id) return res.status(401).json({ message: "Authentication required" });
    try {
        if (!isSecurityAuthorizationReady()) return res.status(503).json({ message: "Authorization is unavailable" });
        const allowed = await permissionService.hasPermission(req.user._id, permissionKey);
        if (!allowed) return res.status(403).json({ message: "Access denied" });
        req.requiredPermission = permissionKey;
        return next();
    } catch (error) {
        return res.status(503).json({ message: "Authorization is unavailable" });
    }
};
middleware.permissionKey = permissionKey;
return middleware;
};

const requireAnyPermission = (keys) => {
const middleware = async (req, res, next) => {
    if (!req.user || !req.user._id) return res.status(401).json({ message: "Authentication required" });
    try {
        if (!isSecurityAuthorizationReady()) return res.status(503).json({ message: "Authorization is unavailable" });
        for (const key of keys) {
            if (await permissionService.hasPermission(req.user._id, key)) {
                req.requiredPermission = key;
                return next();
            }
        }
        return res.status(403).json({ message: "Access denied" });
    } catch (_) {
        return res.status(503).json({ message: "Authorization is unavailable" });
    }
};
middleware.permissionKeys = keys.slice();
return middleware;
};

// Wait for durable audit persistence before sending a successful mutation
// response. This does not make the domain write and audit atomic.
const auditSuccessfulMutation = (action, targetType) => (handler) => async (req, res, next) => {
    const sendJson = res.json.bind(res);
    let handled = false;
    res.json = (body) => {
        // Transactional controllers have already persisted this event with the
        // domain mutation. Do not create a second, non-transactional event.
        if (req.auditRecorded === true) return sendJson(body);
        if (handled || res.statusCode < 200 || res.statusCode >= 300) return sendJson(body);
        handled = true;
        const mongoose = require("mongoose");
        const { createAuditEvent } = require("../services/auditService");
        const candidate = body && (body._id || body.id || body.user?._id || body.student?._id);
        const rawId = candidate || req.params.id;
        let targetId;
        try { if (rawId && mongoose.isValidObjectId(rawId)) targetId = new mongoose.Types.ObjectId(rawId); } catch (_) { /* omit untrusted target */ }
        return createAuditEvent({
            actor: req.user._id,
            action,
            targetType,
            ...(targetId ? { targetId } : {}),
            outcome: "success"
        }).then(() => sendJson(body)).catch(async () => {
            if (req.file && req.file.path) {
                try { await require("fs/promises").unlink(req.file.path); } catch (_) { /* no success response is sent */ }
            }
            res.statusCode = 503;
            return sendJson({ message: "The operation could not be confirmed because audit storage is unavailable" });
        });
    };
    try { return await handler(req, res, next); } catch (error) { return next(error); }
};

module.exports = { requirePermission, requireAnyPermission, auditSuccessfulMutation, permissionService };
