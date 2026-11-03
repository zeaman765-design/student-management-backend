# Student Identity Verification Requirements Specification

> **Document Status:** Requirements Specification — Approved Architecture Design  
> **Target System:** ASTU Student Management System (Backend & Security Architecture)  
> **Roadmap Item:** Roadmap Item 3 of 6 — University Academic Workflows  
> **Date:** October 2026  

---

## 1. Purpose, Scope, and Non-Goals

### 1.1 Purpose
This document establishes the official requirements and architectural design for student identity verification in the ASTU Student Management System. Student identity verification binds an authenticated user account (`User`) to an institutional student academic record (`Student`), granting that user authorized access to personal academic data (`students:read:own`) and university catalog permissions.

### 1.2 Scope
- Issuance of verification challenges by authorized institutional operators.
- Out-of-band email delivery of high-entropy verification secrets to the student's registered user account.
- Submission, validation, expiration, and cooldown enforcement for verification challenges.
- Atomic, audited consumption of verification challenges and linking of `Student` records.
- Feature readiness gating, index verification, audit logging, and RBAC authorization.

### 1.3 Explicit Non-Goals
- **No Self-Service Student Record Creation:** Students cannot create their own `Student` profile or invent their student numbers.
- **No Direct Identity Mutation via CRUD:** Standard student creation (`POST /api/students`) and update (`PUT /api/students/:id`) routes must never accept or mutate identity-linking fields.
- **No Plaintext Secret Persistence:** The database, logs, diagnostics, and API responses must never store, format, or output raw verification codes.
- **No Automatic Role Granting:** Linking a student record verifies identity for the `student` role; it does not automatically provision or grant higher administrative privileges.
- **No Arbitrary Email Redirection:** Verification codes are never sent to unverified or arbitrary email addresses supplied in request payloads.
- **No Immediate Production Email Dispatch Without Provider Infrastructure:** Email delivery contracts are specified as an abstraction interface until an approved transport (e.g., SMTP/SES) is provisioned and audited.

---

## 2. Existing Functionality vs. Planned Functionality

| Capability | Current State in Codebase | Planned Next Implementation | Evidence / References |
|---|---|---|---|
| **Cryptographic Primitives** | Implemented & verified | Adopt as-is | [`backend/services/studentVerificationCrypto.js`](file:///C:/Users/Asche1/Desktop/Student%20Managment%20System/backend/services/studentVerificationCrypto.js#L1-L40): 256-bit entropy (`crypto.randomBytes(32)`), Base64URL 43-character codes, SHA-256 hex digests, constant-time comparison (`crypto.timingSafeEqual`). |
| **Data Schema & Model** | Implemented & validated | Adopt as-is (strict validation) | [`backend/models/StudentVerification.js`](file:///C:/Users/Asche1/Desktop/Student%20Managment%20System/backend/models/StudentVerification.js#L3-L37): strict schema with `student`, `challengeId`, `intendedUser`, `codeDigest` (`select: false`), `issuedAt`, `expiresAt`, `failedAttempts` (max 5), `cooldownUntil`, `consumedAt`, `issuedBy`. |
| **Student Schema** | Implemented | Preserve unchanged | [`backend/models/student.js:40-59`](file:///C:/Users/Asche1/Desktop/Student%20Managment%20System/backend/models/student.js#L40-L59): contains `studentNumber`, `linkedUser`, `identityVerifiedAt`, `identityVerifiedBy`. No email field is added to `Student`. |
| **User Schema & Email** | Implemented | Use `User.email` as destination | [`backend/models/User.js:11-17`](file:///C:/Users/Asche1/Desktop/Student%20Managment%20System/backend/models/User.js#L11-L17): `User.email` is lowercase and unique. Existing authentication does not verify email ownership; delivering the verification secret establishes mailbox ownership. |
| **Indexes** | Defined in schema; checked by readiness | Deploy challenge index via script | Declared in `StudentVerification.js`: `student_verification_identity_unique`, `student_verification_challenge_unique`, `verification_expiry_lookup`, `verification_cooldown_lookup`. Ignored by general security startup to avoid blocking core services ([`backend/services/securityReadiness.js:53-56`](file:///C:/Users/Asche1/Desktop/Student%20Managment%20System/backend/services/securityReadiness.js#L53-L56)). |
| **Identity Protection on Student** | Fully protected in controllers | Maintain strict isolation | [`backend/controllers/studentController.js:123-138`](file:///C:/Users/Asche1/Desktop/Student%20Managment%20System/backend/controllers/studentController.js#L123-L138): `studentNumber`, `linkedUser`, `identityVerifiedAt`, `identityVerifiedBy` are stripped on update; requests containing only these fields return HTTP 400. |
| **Read-Access Scoping** | Enforced | Connect to verified identity | [`backend/services/studentRecordAccess.js:1-8`](file:///C:/Users/Asche1/Desktop/Student%20Managment%20System/backend/services/studentRecordAccess.js#L1-L8): `students:read:own` query filter requires `{ linkedUser: userId, identityVerifiedAt: { $type: "date" }, identityVerifiedBy: { $type: "objectId" } }`. |
| **Effective Permissions Gating** | Enforced | Activate once verified | [`backend/services/permissionService.js:85-107`](file:///C:/Users/Asche1/Desktop/Student%20Managment%20System/backend/services/permissionService.js#L85-L107): `student` role users receive catalog/read permissions only if linked and verified. |
| **Readiness Gating** | Implemented (fails closed) | Provide verified configuration | [`backend/services/securityReadiness.js:292-360`](file:///C:/Users/Asche1/Desktop/Student%20Managment%20System/backend/services/securityReadiness.js#L292-L360): `checkStudentVerificationReadiness()` verifies DB connection, indexes, permission definition, authorized role mappings, and provisioning. Currently returns `studentVerificationReady = false`. |
| **HTTP Endpoints & Routes** | None | Implement challenge & verify endpoints | Add issuance and verification endpoints in backend routes. |
| **Challenge Service** | None | Implement `studentVerificationService.js` | Lifecycle orchestration: issuance, hashing, 15-minute expiry, attempt counting, 30-minute cooldown, transactional consumption, and linking. |
| **Email Delivery Transport** | None | Define interface & mock for tests | `package.json` contains no mailer packages. Delivery is abstracted via `EmailDeliveryService`. |

---

## 3. Authorization Design & Role Model Analysis

### 3.1 Role Model Audit Findings
1. **Canonical Role Enum:**  
   [`backend/models/Role.js:13`](file:///C:/Users/Asche1/Desktop/Student%20Managment%20System/backend/models/Role.js#L13) strictly restricts role keys via Mongoose enum to:
   ```javascript
   enum: ["student", "lecturer", "academic_staff", "system_admin"]
   ```
2. **Absence of Registrar Role:**  
   There is **no** `registrar` role defined in `Role.js`, `permissionMatrix.js`, or `systemAdminBootstrapService.js`. Any attempt to assign a `registrar` role would fail Mongoose schema validation.
3. **Status of Academic Staff:**  
   [`backend/services/permissionMatrix.js:26`](file:///C:/Users/Asche1/Desktop/Student%20Managment%20System/backend/services/permissionMatrix.js#L26) assigns empty permissions to `academic_staff`:
   ```javascript
   // Staff entries intentionally have no academic permissions until assignment
   // models and scope checks exist. System-admin assignments are manually provisioned.
   academic_staff: []
   ```
   Furthermore, [`backend/services/permissionService.js:101-104`](file:///C:/Users/Asche1/Desktop/Student%20Managment%20System/backend/services/permissionService.js#L101-L104) explicitly denies assignment-scoped data keys to `academic_staff` until assignment models exist.
4. **Current Authorized Issuer Role:**  
   Under the verified codebase architecture, **`system_admin` is the only active administrative role authorized to issue challenges**.

### 3.2 Granular Permission Keys
Consistent with ASTU permission conventions (`<resource>:<action>`):

1. **`student_verifications:create`**:
   - **Resource:** `student_verifications`
   - **Action:** `create`
   - **Purpose:** Authorizes institutional administrators (`system_admin`) to issue a verification challenge for a specific student and intended user.
2. **`student_verifications:verify`**:
   - **Resource:** `student_verifications`
   - **Action:** `verify`
   - **Purpose:** Authorizes an authenticated user to submit an opaque challenge code to verify their identity.

---

## 4. Challenge Lifecycle & Workflows

### 4.1 State Diagram
```
             [Admin Issues Challenge]
            (Must not be in cooldown)
                        │
                        ▼
                  ┌───────────┐
                  │  PENDING  │ ◄─────────────────────────┐
                  └─────┬─────┘                           │
                        │                                 │
     ┌──────────────────┼─────────────────┐               │ Cooldown
     │                  │                 │               │ expires
     │ Wrong code       │ 15 min elapse   │               │ (30 min)
     ▼ (<5 attempts)    ▼                 ▼               │
┌─────────┐       ┌───────────┐     ┌──────────┐          │
│ FAILED  │       │  EXPIRED  │     │ COOLDOWN ├──────────┘
└─────────┘       └───────────┘     │ (5 fails)│
     │                              └──────────┘
     │ Correct code                      ▲
     │ (within 15 min                    │ 5th wrong code
     │  & not in cooldown)               │
     ▼                                   │
┌───────────┐                            │
│ CONSUMED  │ ───────────────────────────┘
└───────────┘
      │
      ▼
[Atomic Identity Link Established]
```

### 4.2 Workflow Steps

#### Phase 1: Challenge Issuance
1. **Actor:** Authorized administrator holding `student_verifications:create` (`system_admin`).
2. **Request:** `POST /api/students/:id/verification/challenge` with body:
   ```json
   {
       "intendedUser": "<userObjectId>"
   }
   ```
3. **Preconditions & Strict Validation:**
   - Security readiness check (`isStudentVerificationReady()`) must be `true`.
   - The target `Student` record (`:id`) must exist and must not already have a linked user (`linkedUser == null`) or verified timestamp (`identityVerifiedAt == null`).
   - The `intendedUser` field is **required**. The referenced `User` account must exist and must not be disabled (`disabledAt == null`).
   - The referenced `User` account must not already be linked to another student record (enforced via pre-check and `student_linked_user_unique` index).
   - **No Arbitrary Destination Email:** The request must NOT accept a destination email in the body. The destination email is strictly resolved by loading `User.findById(intendedUser)` and reading `User.email`.
   - **Cooldown Check (No Cooldown Bypass):**
     - Query existing `StudentVerification` record for `student`.
     - If `cooldownUntil` is set and `new Date() < cooldownUntil`:
       - Calculate remaining minutes: `Math.ceil((cooldownUntil - new Date()) / 60000)`.
       - **REJECT the issuance request immediately with HTTP 429:**
         `"Cannot issue a new verification challenge while cooldown is active. Cooldown expires in X minute(s)."`
       - An administrator cannot bypass the 30-minute cooldown by reissuing.
     - If existing challenge is already `consumedAt`:
       - Reject with HTTP 409 Conflict (`"This student identity record has already been verified."`).
4. **Execution & Reissuance Semantics:**
   - If a previous challenge exists but its cooldown has expired (`new Date() >= cooldownUntil` or `cooldownUntil` is unset) and it is unconsumed:
     - The previous code is **invalidated** by generating a new high-entropy secret and overwriting `codeDigest`.
     - `failedAttempts` is reset to 0, and `cooldownUntil` is cleared.
   - Generate 256-bit random code via `studentVerificationCrypto.generateVerificationCode()`.
   - Compute SHA-256 digest via `studentVerificationCrypto.digestVerificationCode(code)`.
   - Generate unique random string `challengeId`.
   - Set `issuedAt = new Date()`, `expiresAt = new Date(issuedAt.getTime() + 15 * 60 * 1000)` (15 minutes).
   - Upsert/save `StudentVerification` document:
     ```javascript
     {
         student: studentId,
         intendedUser: intendedUserId,
         challengeId: newChallengeId,
         codeDigest: newDigest,
         issuedAt: now,
         expiresAt: fifteenMinutesLater,
         failedAttempts: 0,
         cooldownUntil: undefined,
         consumedAt: undefined,
         issuedBy: req.user._id
     }
     ```
   - Dispatch code to `intendedUser.email` via `EmailDeliveryService` (Section 4.3).
5. **Response:**
   - HTTP 201 Created: `{ message: "Verification challenge issued successfully", challengeId, expiresAt }`.
   - **CRITICAL:** The raw verification code is **never** returned in the HTTP response body, headers, or server logs.

#### Phase 2: Email Delivery & Mailbox Ownership Verification
1. The raw verification code is passed exclusively in-memory to `EmailDeliveryService`.
2. The email destination is strictly `intendedUser.email`.
3. **Mailbox Ownership Assurance:** Because `User.email` is self-asserted during registration and not independently verified prior to this flow, delivering the high-entropy 43-character secret out-of-band to that mailbox ensures that only the rightful mailbox owner can retrieve the code. Successfully submitting this code simultaneously establishes mailbox ownership and authenticates the student identity binding.
4. The email template contains:
   - Student name and student number.
   - The verification code (formatted clearly for input).
   - Expiration notice (15 minutes from issuance).
   - Security warning advising the recipient never to share the code.
5. If email dispatch encounters a transport error:
   - Challenge creation is aborted so an unreachable challenge is not left pending.
   - An audit event (`student_verification.dispatch_failure`) is recorded.

#### Phase 3: Challenge Verification & Identity Linking
1. **Actor:** Authenticated user (`req.user._id`) holding `student_verifications:verify`.
2. **Request:** `POST /api/students/verification/verify` with payload `{ challengeId, code }`.
3. **Preconditions & Validation:**
   - Validate format of `challengeId` and `code` (`CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/`).
   - Query `StudentVerification.findOne({ challengeId })` projecting `+codeDigest`.
   - If not found: return HTTP 404 ("Invalid verification challenge").
   - If `consumedAt` is set: return HTTP 409 ("This verification challenge has already been used").
   - If `new Date() > expiresAt`: return HTTP 410 ("This verification challenge has expired. Please contact an administrator.").
   - If `cooldownUntil && new Date() < cooldownUntil`:
     - Calculate remaining minutes: `Math.ceil((cooldownUntil - now) / 60000)`.
     - Return HTTP 429 (`"Too many failed attempts. Verification is locked. Please try again in X minute(s)."`).
   - **Intended User Match Verification:**
     - Assert `String(challenge.intendedUser) === String(req.user._id)`.
     - If mismatch: return HTTP 403 ("This verification challenge is bound to another user account").
4. **Code Verification:**
   - Execute constant-time digest comparison: `verifyVerificationCode(code, challenge.codeDigest)`.
   - **If Code Matches:**
     - Execute within `runAuditedTransaction`:
       a. Atomically set `consumedAt = now` on `StudentVerification`.
       b. Atomically update `Student`:
          - `linkedUser = req.user._id`
          - `identityVerifiedAt = now`
          - `identityVerifiedBy = challenge.issuedBy`
       c. The unique partial index `student_linked_user_unique` guarantees the user is not already linked to another student.
       d. Record audit event: `student.verify_identity` (success).
     - Return HTTP 200: `{ message: "Identity verified successfully. Student record is now linked." }`.
   - **If Code Fails to Match:**
     - Increment `failedAttempts += 1`.
     - If `failedAttempts >= 5`:
       - Set `cooldownUntil = new Date(Date.now() + 30 * 60 * 1000)` (30 minutes).
       - Record audit event: `student.verify_identity` (cooldown_triggered).
       - Save document.
       - Return HTTP 429 ("Incorrect code. Maximum attempts reached. Verification locked for 30 minutes.").
     - Else:
       - Save document.
       - Remaining attempts = `5 - failedAttempts`.
       - Return HTTP 400 (`Incorrect verification code. ${remaining} attempt(s) remaining.`).

---

## 5. Security & Invariant Rules

### 5.1 15-Minute Expiry & 30-Minute Cooldown Policy
1. **Expiry:**
   - `expiresAt = issuedAt + 15 minutes` (strictly `900,000 ms`).
   - Any attempt submitted after `expiresAt` is rejected with HTTP 410 Gone.
   - An expired challenge cannot be used; a new challenge must be issued after any active cooldown has ended.
2. **Cooldown & Reissuance Invariant:**
   - Upon the 5th failed attempt: `cooldownUntil = now + 30 minutes` (`1,800,000 ms`).
   - During cooldown, all verification submissions return HTTP 429 immediately without invoking cryptographic hashing.
   - **Reissuance Barrier:** Reissuing a code while `now < cooldownUntil` is strictly forbidden and rejected with HTTP 429. Reissuance cannot bypass the 30-minute security throttling window.
   - Once cooldown expires (`now >= cooldownUntil`):
     - An administrator may issue a new challenge, which overwrites the code and sets `failedAttempts = 0`.
     - If cooldown elapsed but the 15-minute `expiresAt` has passed, the challenge is expired (HTTP 410) and requires reissuance.

### 5.2 Concurrency, Replay Prevention, and Race Conditions
1. **Atomic Consumption:**
   - Two concurrent verify requests with the same code must not double-link or corrupt state.
   - Verification and linking MUST execute within a MongoDB transaction using `runAuditedTransaction`.
   - The query condition for consumption must assert `consumedAt: { $exists: false }`:
     ```javascript
     const updatedChallenge = await StudentVerification.findOneAndUpdate(
         { _id: challenge._id, consumedAt: { $exists: false } },
         { $set: { consumedAt: new Date() } },
         { session, new: true }
     );
     if (!updatedChallenge) throw makeError(409, "Verification challenge already consumed");
     ```
2. **One-to-One User-Student Invariant:**
   - Model index `student_linked_user_unique` (`{ linkedUser: 1 }`, partial for ObjectId) guarantees at the database level that no user account can ever be linked to multiple `Student` records.
   - If collision occurs, `isDuplicateKeyError()` catches code `11000` and returns HTTP 409 with `"A student is already linked to this user account"`.
3. **One Identity Challenge Lifecycle per Student:**
   - Model index `student_verification_identity_unique` (`{ student: 1 }`, unique) guarantees that each student record has exactly one tracking verification history document.

### 5.3 Secret Protection and Sanitization
1. **Raw Codes in Memory Only:**
   - The raw 43-character Base64URL code exists only in memory during the generation turn and is passed to `EmailDeliveryService`.
   - Never logged to stdout, stderr, debug logs, or persistent stores.
   - Never included in any HTTP response payload or header.
2. **Database Protection:**
   - Only `codeDigest` (SHA-256 hex string) is saved to MongoDB.
   - Schema defines `codeDigest` with `select: false` so generic queries omit it by default.
3. **Logging & Diagnostics:**
   - Audit logs record only opaque identifiers: `actor`, `targetId` (`student._id`), `challengeId`, and outcome (`success`, `failure`, `cooldown_triggered`).
   - No emails, codes, or tokens are included in `AuditLog` metadata.

---

## 6. Email Infrastructure & Delivery Strategy

### 6.1 Current Gap
- `package.json` contains no mail delivery libraries.
- No SMTP, AWS SES, or external email client currently exists in `backend/`.

### 6.2 Required Architecture: `EmailDeliveryService` Abstraction
To keep unit tests 100% database-free and network-free while enabling future production transport:
1. Define a strict interface in `backend/services/emailDeliveryService.js`:
   ```javascript
   /**
    * @param {Object} params
    * @param {string} params.to - Destination email from User.email
    * @param {string} params.studentName - Full name of student
    * @param {string} params.studentNumber - Student ID number (if available)
    * @param {string} params.verificationCode - Raw 43-character code
    * @param {Date} params.expiresAt - Expiration timestamp
    * @returns {Promise<{ delivered: boolean, messageId?: string }>}
    */
   async function sendStudentVerificationEmail({ to, studentName, studentNumber, verificationCode, expiresAt }) { ... }
   ```
2. **Test Environment Contract:**
   - All unit tests inject an in-memory stub: `sendStudentVerificationEmail: async () => ({ delivered: true, messageId: "stub-id" })`.
   - Unit tests verify that the code passed to the transport matches canonical format and that transport failures abort challenge creation safely.
3. **Production Implementation Prerequisite:**
   - Before deploying the feature to production, an approved transport library (e.g. `@aws-sdk/client-ses` or `nodemailer` with verified TLS) must be vetted, dependencies installed, and transport credentials provisioned.

---

## 7. Audit Events & Observability

Every identity verification mutation must record an approved audit event inside the transaction via `services/auditService.js`:

| Action | Target Type | Target ID | Required Metadata | Audit Outcome |
|---|---|---|---|---|
| `student_verification.issue` | `Student` | `student._id` | `challengeId`, `expiresAt`, `intendedUser` | `success` |
| `student_verification.verify` | `Student` | `student._id` | `challengeId`, `linkedUser` | `success` |
| `student_verification.cooldown` | `Student` | `student._id` | `challengeId`, `failedAttempts: 5`, `cooldownUntil` | `failure` |
| `student_verification.rejected` | `Student` | `student._id` | `challengeId`, `reason: "expired" \| "mismatch"` | `failure` |

---

## 8. Readiness Gates & Safe Activation

The feature must remain **disabled** until all safety gates in `backend/services/securityReadiness.js` pass:

1. **Database Index Deployment:**
   - The partial unique index `student_verification_challenge_unique` must be built on the production collection via manual operator script (`scripts/ensureSecurityIndexes.js`).
2. **Permission Matrix Integration:**
   - `student_verifications:create` and `student_verifications:verify` must be added to `backend/services/permissionMatrix.js`.
   - Canonical role mappings must be configured and provisioned in the database.
3. **Readiness Verification Execution:**
   - `checkStudentVerificationReadiness()` must be updated to pass configured parameters (`permissionDefinition`, `authorizedRoleIds`, `verifyProvisioning`) and return `issues.length === 0`.
   - If readiness evaluates to `false`, all verification endpoints must return HTTP 503 ("Student verification service is not ready").

---

## 9. Verification & Testing Requirements

### 9.1 Database-Free Unit Tests
A dedicated unit test suite (`backend/tests/studentVerificationWorkflow.unit.test.js`) must be created covering:
1. **Challenge Issuance:**
   - Authorized admin creates challenge specifying `intendedUser` -> code generated, hashed, saved, and dispatched to `intendedUser.email` via stubbed email transport.
   - Request omitting `intendedUser` is rejected with HTTP 400.
   - Request attempting to supply an arbitrary `destinationEmail` in the body is ignored or rejected.
   - Raw code is received by email stub, NOT present in controller HTTP response.
   - Expiration timestamp is exactly 15 minutes in the future.
   - Issuance during active cooldown (`now < cooldownUntil`) is rejected with HTTP 429.
   - Issuance after cooldown expiry invalidates old code and resets `failedAttempts = 0`.
   - Target student already linked or verified rejected with HTTP 409.
   - Target user already linked to another student rejected with HTTP 409.
2. **Verification & Linking:**
   - Correct code submitted by `intendedUser` within 15 minutes -> sets `consumedAt`, updates `Student.linkedUser`, `identityVerifiedAt`, `identityVerifiedBy` in transaction.
   - Read filter (`studentRecordAccess`) now permits student to read own record.
   - Code submitted by a different user account than `intendedUser` rejected with HTTP 403.
   - Expired challenge (>15m) rejected with HTTP 410.
   - Incorrect code increments `failedAttempts` and returns HTTP 400 with remaining count.
   - 5th incorrect code sets `cooldownUntil` for 30 minutes and returns HTTP 429.
   - Subsequent attempt during 30-minute cooldown immediately returns HTTP 429 without checking digest.
   - Already consumed challenge rejected with HTTP 409.
   - Replay / concurrent submission: second attempt is rejected.
3. **Audit Logging & Transaction Integrity:**
   - Audit failure aborts challenge consumption and leaves student unlinked.
   - Transaction conflict maps to HTTP 409.
   - Replica set requirement failure maps to HTTP 503.

### 9.2 Integration Testing Plan (Deferred to Environment Opt-in)
- In line with project testing conventions (`runIntegrationTest.js`), integration tests require explicit opt-in against a dedicated replica set to verify real MongoDB transaction rollback and unique partial index collisions.

---

## 10. Summary of Architectural Decisions & Implementation Steps

### 10.1 Confirmed Decisions
1. **Email Destination Authority:**  
   The `Student` schema remains unchanged. Challenges must bind to an `intendedUser` specified by the administrator. Delivery is dispatched exclusively to `User.email` belonging to that `intendedUser`. Delivering the secret token to that address establishes mailbox ownership as part of verification.
2. **Reissuance and Cooldown Policy:**  
   Five failed attempts trigger a 30-minute cooldown. Reissuance while cooldown is active is strictly blocked (HTTP 429). After cooldown expires, reissuance generates a new code, supersedes previous codes, and resets `failedAttempts = 0`.
3. **Issuer Role:**  
   Restricted to `system_admin` holding `student_verifications:create` under the existing role model.

### 10.2 Recommended Implementation Order
1. **Step 1:** Implement `services/emailDeliveryService.js` (interface + safe logging/stub for tests).
2. **Step 2:** Implement `services/studentVerificationService.js` containing the audited challenge issuance and verification transaction logic.
3. **Step 3:** Register permission keys in `services/permissionMatrix.js` and wire controllers in `routes/studentRoute.js`.
4. **Step 4:** Implement comprehensive database-free unit tests in `tests/studentVerificationWorkflow.unit.test.js`.
5. **Step 5:** Review readiness gates in `services/securityReadiness.js` and verify index readiness scripts.
