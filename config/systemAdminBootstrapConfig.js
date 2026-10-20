"use strict";

const ACTOR_ID_PATTERN = /^[a-f\d]{24}$/i;

class SystemAdminBootstrapConfigError extends Error {
    constructor(code) {
        const messages = {
            DISABLED: "The one-time system administrator bootstrap is not explicitly enabled.",
            ACTOR_REQUIRED: "A trusted bootstrap actor must be explicitly configured.",
            ACTOR_INVALID: "The trusted bootstrap actor configuration is invalid."
        };
        super(messages[code] || "System administrator bootstrap configuration is invalid.");
        this.name = "SystemAdminBootstrapConfigError";
        this.code = code;
    }
}

// Values are intentionally read only from the process environment owned by
// the trusted operator launching the one-time CLI. Callers cannot inject a
// configuration object into the mutating service API.
const loadSystemAdminBootstrapConfig = () => {
    const environment = process.env;
    if (environment.ASTU_SYSTEM_ADMIN_BOOTSTRAP_ENABLED !== "true") {
        throw new SystemAdminBootstrapConfigError("DISABLED");
    }

    const actorUserId = environment.ASTU_SYSTEM_ADMIN_BOOTSTRAP_ACTOR_ID;
    if (typeof actorUserId !== "string" || actorUserId.trim() === "") {
        throw new SystemAdminBootstrapConfigError("ACTOR_REQUIRED");
    }
    if (!ACTOR_ID_PATTERN.test(actorUserId)) {
        throw new SystemAdminBootstrapConfigError("ACTOR_INVALID");
    }

    return Object.freeze({ enabled: true, actorUserId: actorUserId.toLowerCase() });
};

module.exports = {
    loadSystemAdminBootstrapConfig,
    SystemAdminBootstrapConfigError
};
