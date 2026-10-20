const crypto = require("node:crypto");

const CODE_BYTES = 32;
const CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const DIGEST_PATTERN = /^[a-f0-9]{64}$/i;

// A 256-bit random value is used so a fast SHA-256 digest remains resistant
// to offline guessing if the verification collection is disclosed. Callers
// must deliver the returned value through an approved private channel and
// must never log it or include it in an HTTP response.
const generateVerificationCode = () => crypto.randomBytes(CODE_BYTES).toString("base64url");

const isCanonicalCode = (code) => {
    if (typeof code !== "string" || !CODE_PATTERN.test(code)) return false;
    const bytes = Buffer.from(code, "base64url");
    return bytes.length === CODE_BYTES && bytes.toString("base64url") === code;
};

const digestVerificationCode = (code) => {
    if (!isCanonicalCode(code)) {
        throw new TypeError("Verification code format is invalid");
    }
    return crypto.createHash("sha256").update(code, "ascii").digest("hex");
};

const verifyVerificationCode = (code, digest) => {
    if (!isCanonicalCode(code) || typeof digest !== "string" || !DIGEST_PATTERN.test(digest)) {
        return false;
    }
    const suppliedDigest = Buffer.from(digestVerificationCode(code), "hex");
    const storedDigest = Buffer.from(digest, "hex");
    return crypto.timingSafeEqual(suppliedDigest, storedDigest);
};

module.exports = {
    CODE_BYTES,
    generateVerificationCode,
    digestVerificationCode,
    verifyVerificationCode
};
