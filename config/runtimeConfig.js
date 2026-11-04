const DEFAULT_DEVELOPMENT_ORIGIN = "http://localhost:5173";
const MIN_JWT_SECRET_BYTES = 32;

const invalidConfiguration = (message) => {
    const error = new Error(message);
    error.name = "RuntimeConfigurationError";
    return error;
};

const looksLikePlaceholder = (value) => /(?:<[^>]*>|\b(?:your|replace|change|insert)[_ -]?(?:mongodb|mongo|jwt|secret|uri|value|me)|\bplaceholder\b|\bchangeme\b|\bexample(?:\.com)?\b)/i.test(value);

const repeatsShortPattern = (value) => {
    for (let size = 1; size <= 4; size += 1) {
        if (value.length % size === 0 && value === value.slice(0, size).repeat(value.length / size)) return true;
    }
    return false;
};

const validateMongoUri = (value) => {
    if (typeof value !== "string" || value.trim() === "") {
        throw invalidConfiguration("MONGODB_URI is required");
    }
    if (value.trim() !== value || !/^mongodb(?:\+srv)?:\/\//i.test(value) || looksLikePlaceholder(value)) {
        throw invalidConfiguration("MONGODB_URI must contain a configured MongoDB connection URI");
    }
    const address = value.replace(/^mongodb(?:\+srv)?:\/\//i, "").split(/[/?#]/, 1)[0];
    if (!address) throw invalidConfiguration("MONGODB_URI must contain a configured MongoDB connection URI");
    return value;
};

const validateJwtSecret = (value) => {
    if (typeof value !== "string" || value.trim() !== value || Buffer.byteLength(value, "utf8") < MIN_JWT_SECRET_BYTES) {
        throw invalidConfiguration(`JWT_SECRET must be a configured random value of at least ${MIN_JWT_SECRET_BYTES} bytes`);
    }
    const normalized = value.toLowerCase();
    const distinctCharacters = new Set(value).size;
    if (looksLikePlaceholder(value) || /^(?:password|secret|jwtsecret|secretkey|testsecret|defaultsecret)/i.test(normalized) ||
        repeatsShortPattern(value) || distinctCharacters < 8) {
        throw invalidConfiguration("JWT_SECRET must be a configured random value of at least 32 bytes");
    }
    return value;
};

const resolveAllowedCorsOrigins = (environment = process.env) => {
    const configured = environment.ASTU_CORS_ORIGINS;
    if (configured === undefined) {
        return environment.NODE_ENV === "production" ? [] : [DEFAULT_DEVELOPMENT_ORIGIN];
    }
    if (typeof configured !== "string") {
        throw invalidConfiguration("ASTU_CORS_ORIGINS must be a comma-separated list of exact HTTP or HTTPS origins");
    }
    if (configured.trim() === "") return [];

    const origins = configured.split(",").map((origin) => origin.trim());
    if (origins.some((origin) => !origin || origin === "*")) {
        throw invalidConfiguration("ASTU_CORS_ORIGINS must contain exact HTTP or HTTPS origins");
    }
    for (const origin of origins) {
        let parsed;
        try { parsed = new URL(origin); } catch (_) {
            throw invalidConfiguration("ASTU_CORS_ORIGINS contains an invalid origin");
        }
        if (!/^https?:$/.test(parsed.protocol) || parsed.origin !== origin || parsed.username || parsed.password ||
            parsed.pathname !== "/" || parsed.search || parsed.hash) {
            throw invalidConfiguration("ASTU_CORS_ORIGINS must contain exact HTTP or HTTPS origins");
        }
    }
    return [...new Set(origins)];
};

const createCorsOriginCallback = (environmentProvider = () => process.env) => (origin, callback) => {
    if (typeof origin !== "string") return callback(null, false);
    try {
        const allowedOrigins = resolveAllowedCorsOrigins(environmentProvider());
        return callback(null, allowedOrigins.includes(origin) ? origin : false);
    } catch (_) {
        return callback(null, false);
    }
};

const resolveTrustProxy = (environment = process.env) => {
    const value = environment.ASTU_TRUST_PROXY;
    if (value === undefined || value === "" || value === false || value === "false") {
        return false;
    }
    if (value === true || value === "true") {
        throw invalidConfiguration("ASTU_TRUST_PROXY cannot be set to true. Use an explicit hop count (e.g. 1) or false.");
    }
    if (typeof value === "number") {
        if (Number.isInteger(value) && value >= 1 && value <= 10) return value;
        throw invalidConfiguration("ASTU_TRUST_PROXY must be a positive integer hop count (e.g. 1) or false");
    }
    if (typeof value === "string" && /^[1-9]\d*$/.test(value.trim())) {
        const num = Number(value.trim());
        if (num >= 1 && num <= 10) return num;
    }
    throw invalidConfiguration("ASTU_TRUST_PROXY must be a positive integer hop count (e.g. 1) or false");
};

const resolvePublicRegistration = (environment = process.env) => {
    const value = environment.ENABLE_PUBLIC_REGISTRATION;
    if (value === undefined || value === "") {
        return environment.NODE_ENV === "production" ? false : true;
    }
    if (value === true || value === "true") {
        return true;
    }
    if (value === false || value === "false") {
        return false;
    }
    throw invalidConfiguration("ENABLE_PUBLIC_REGISTRATION must be 'true' or 'false'");
};

const FROM_EMAIL_PATTERN = /^(?:([^<>\r\n]+)\s+<([^\s@]+@[^\s@]+\.[^\s@]+)>|([^\s@]+@[^\s@]+\.[^\s@]+))$/;
const RESEND_API_KEY_PATTERN = /^re_[A-Za-z0-9_]{16,}$/;

const looksLikeApiKeyPlaceholder = (value) =>
    /(?:placeholder|changeme|replace|your[-_]?key|api[-_]?key|sample|example)/i.test(value);

const resolveResendConfig = (environment = process.env) => {
    const apiKey = environment.RESEND_API_KEY;
    const fromEmail = environment.RESEND_FROM_EMAIL;

    const hasApiKey = typeof apiKey === "string" && apiKey.trim() !== "";
    const hasFromEmail = typeof fromEmail === "string" && fromEmail.trim() !== "";

    if (!hasApiKey && !hasFromEmail) {
        return {
            configured: false,
            apiKey: null,
            fromEmail: null
        };
    }

    if (hasApiKey && !hasFromEmail) {
        throw invalidConfiguration("RESEND_FROM_EMAIL is required when RESEND_API_KEY is configured");
    }

    if (!hasApiKey && hasFromEmail) {
        throw invalidConfiguration("RESEND_API_KEY is required when RESEND_FROM_EMAIL is configured");
    }

    const trimmedKey = apiKey.trim();
    if (trimmedKey !== apiKey || !RESEND_API_KEY_PATTERN.test(trimmedKey) || looksLikeApiKeyPlaceholder(trimmedKey)) {
        throw invalidConfiguration("RESEND_API_KEY must contain a configured Resend API key");
    }

    const trimmedFrom = fromEmail.trim();
    if (trimmedFrom !== fromEmail) {
        throw invalidConfiguration("RESEND_FROM_EMAIL must contain a valid sender email address");
    }

    const match = trimmedFrom.match(FROM_EMAIL_PATTERN);
    if (!match) {
        throw invalidConfiguration("RESEND_FROM_EMAIL must contain a valid sender email address");
    }

    const emailPart = match[2] || match[3];
    const namePart = match[1] ? match[1].trim() : "";
    if (looksLikePlaceholder(emailPart) || (namePart && looksLikePlaceholder(namePart))) {
        throw invalidConfiguration("RESEND_FROM_EMAIL must contain a valid sender email address");
    }

    return {
        configured: true,
        apiKey: trimmedKey,
        fromEmail: trimmedFrom
    };
};

const validateRuntimeEnvironment = (environment = process.env) => {
    validateMongoUri(environment.MONGODB_URI);
    validateJwtSecret(environment.JWT_SECRET);
    const allowedCorsOrigins = resolveAllowedCorsOrigins(environment);
    const trustProxy = resolveTrustProxy(environment);
    const resendConfig = resolveResendConfig(environment);
    const publicRegistration = resolvePublicRegistration(environment);
    return Object.freeze({
        allowedCorsOrigins: Object.freeze(allowedCorsOrigins),
        trustProxy,
        emailDelivery: Object.freeze({
            configured: resendConfig.configured,
            fromEmail: resendConfig.fromEmail
        }),
        publicRegistration
    });
};

module.exports = {
    DEFAULT_DEVELOPMENT_ORIGIN,
    MIN_JWT_SECRET_BYTES,
    repeatsShortPattern,
    validateMongoUri,
    validateJwtSecret,
    resolveAllowedCorsOrigins,
    createCorsOriginCallback,
    resolveTrustProxy,
    resolveResendConfig,
    resolvePublicRegistration,
    validateRuntimeEnvironment
};
