const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
    CODE_BYTES,
    generateVerificationCode,
    digestVerificationCode,
    verifyVerificationCode
} = require("../services/studentVerificationCrypto");

test("verification codes use 256 bits of URL-safe random data", () => {
    const code = generateVerificationCode();
    assert.match(code, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(Buffer.from(code, "base64url").length, CODE_BYTES);
});

test("verification code digest is deterministic and does not equal the code", () => {
    const code = generateVerificationCode();
    const digest = digestVerificationCode(code);
    assert.match(digest, /^[a-f0-9]{64}$/);
    assert.notEqual(digest, code);
    assert.equal(digestVerificationCode(code), digest);
});

test("verification compares valid codes and rejects altered or malformed values", () => {
    const code = generateVerificationCode();
    const digest = digestVerificationCode(code);
    assert.equal(verifyVerificationCode(code, digest), true);
    const alteredCode = `${code[0] === "A" ? "B" : "A"}${code.slice(1)}`;
    assert.equal(verifyVerificationCode(alteredCode, digest), false);
    assert.equal(verifyVerificationCode("not-a-code", digest), false);
    assert.equal(verifyVerificationCode(code, "invalid-digest"), false);
    assert.throws(() => digestVerificationCode("not-a-code"), { name: "TypeError" });
});
