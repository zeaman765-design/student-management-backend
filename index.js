const dotenv = require('dotenv');
dotenv.config();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { createCorsOriginCallback, validateRuntimeEnvironment, resolveTrustProxy } = require('./config/runtimeConfig');
const app = express();
app.disable('x-powered-by');
const configuredTrustProxy = resolveTrustProxy();
if (configuredTrustProxy !== false) {
    app.set('trust proxy', configuredTrustProxy);
}
app.use(helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    contentSecurityPolicy: false
}));
app.use(cors({
    origin: createCorsOriginCallback()
}));
const port = process.env.PORT || 3000;

const connectDB = require('./config/db');
const studentRoutes = require('./routes/studentRoute');
const authRoutes = require('./routes/authRoute');
const userRoutes = require('./routes/userRoute');
const academicYearRoutes = require("./routes/academicYearRoute");
const errorHandler = require('./middleware/errorMiddleware');
const classRoute = require("./routes/classRoute");
const sectionRoute = require("./routes/sectionRoute");
const organizationalUnitRoute = require("./routes/organizationalUnitRoute");
const departmentRoute = require("./routes/departmentRoute");
const programRoute = require("./routes/programRoute");
const AcademicYear = require("./models/AcademicYear");
const OrganizationalUnit = require("./models/OrganizationalUnit");
const Department = require("./models/Department");
const Program = require("./models/Program");
const {
    checkSecurityIndexReadiness,
    checkSecurityAuthorizationReadiness,
    checkStudentVerificationReadiness,
    isStudentVerificationReady
} = require("./services/securityReadiness");
const { checkRequiredIndexReadiness } = require("./services/requiredIndexReadiness");

const checkOrganizationalIndexes = async () => {
    const issues = [];
    for (const [label, Model] of [
        ["OrganizationalUnit", OrganizationalUnit],
        ["Department", Department],
        ["Program", Program]
    ]) {
        const modelIssues = await Model.checkSafeIndexes();
        issues.push(...modelIssues.map((issue) => `[${label} setup] ${issue}`));
    }
    return issues;
};

const logReadinessIssues = (logger, label, issues, includeMessages = false) => {
    if (issues.length > 0) {
        logger.error(`${label} readiness failed`, {
            issueCount: issues.length,
            ...(includeMessages ? { issues } : {})
        });
    }
};

// MongoDB and read-only readiness checks finish before the listener is opened.
// Missing/incompatible required indexes or unsafe academic/reference data
// block startup. Index creation is available only through a manual setup CLI.
const startServer = async (dependencies = {}) => {
    const environment = dependencies.environment || process.env;
    const runtimeConfig = validateRuntimeEnvironment(environment);
    if (runtimeConfig.trustProxy !== false) {
        app.set('trust proxy', runtimeConfig.trustProxy);
    } else {
        app.set('trust proxy', false);
    }
    const connect = dependencies.connect || connectDB;
    const checkAcademicYearIndexes = dependencies.checkAcademicYearIndexes ||
        (() => AcademicYear.checkSafeIndexes());
    const checkOrgIndexes = dependencies.checkOrganizationalIndexes || checkOrganizationalIndexes;
    const checkRequiredIndexes = dependencies.checkRequiredIndexes || checkRequiredIndexReadiness;
    const checkSecurityIndexes = dependencies.checkSecurityIndexes || checkSecurityIndexReadiness;
    const checkAuthorization = dependencies.checkAuthorization || checkSecurityAuthorizationReadiness;
    const checkVerificationReadiness = dependencies.checkStudentVerificationReadiness || checkStudentVerificationReadiness;
    const listen = dependencies.listen || ((listenPort, callback) => app.listen(listenPort, callback));
    const logger = dependencies.logger || console;

    await connect();

    const academicYearIssues = await checkAcademicYearIndexes();
    logReadinessIssues(logger, "[AcademicYear setup]", academicYearIssues);

    const organizationalIssues = await checkOrgIndexes();
    logReadinessIssues(logger, "[Organizational setup]", organizationalIssues);

    const requiredIndexIssues = await checkRequiredIndexes();
    logReadinessIssues(logger, "[Required index setup]", requiredIndexIssues);

    // These checks are read-only and remain separately feature-gated.
    const securityIndexIssues = await checkSecurityIndexes();
    logReadinessIssues(logger, "[Security setup]", securityIndexIssues);

    const authorizationIssues = await checkAuthorization();
    logReadinessIssues(logger, "[Authorization setup]", authorizationIssues);

    const studentVerificationIssues = await checkVerificationReadiness();
    logReadinessIssues(logger, "[Student verification setup]", studentVerificationIssues);

    if (academicYearIssues.length > 0 || organizationalIssues.length > 0 || requiredIndexIssues.length > 0) {
        const error = new Error("Required database indexes or data-integrity checks are not ready; refusing to accept requests.");
        error.name = "RequiredIndexReadinessError";
        error.readiness = Object.freeze({
            mongodbConnected: true,
            requiredIndexesReady: requiredIndexIssues.length === 0,
            academicYearIndexesReady: academicYearIssues.length === 0,
            organizationalIndexesReady: organizationalIssues.length === 0,
            securityIndexesReady: securityIndexIssues.length === 0,
            authorizationReady: authorizationIssues.length === 0,
            studentVerificationReady: studentVerificationIssues.length === 0 && isStudentVerificationReady(),
            applicationReady: false
        });
        throw error;
    }

    const listenPort = dependencies.port !== undefined
        ? dependencies.port
        : (environment.PORT || port);

    const server = listen(listenPort, () => logger.log(`Server is running on http://localhost:${listenPort}`));
    if (server && typeof server.once === "function" && !server.listening) {
        await new Promise((resolve, reject) => {
            server.once("listening", () => resolve());
            server.once("error", reject);
        });
    }
    return {
        server,
        readiness: Object.freeze({
            mongodbConnected: true,
            requiredIndexesReady: true,
            academicYearIndexesReady: academicYearIssues.length === 0,
            organizationalIndexesReady: organizationalIssues.length === 0,
            securityIndexesReady: securityIndexIssues.length === 0,
            authorizationReady: authorizationIssues.length === 0,
            studentVerificationReady: studentVerificationIssues.length === 0 && isStudentVerificationReady(),
            applicationReady: true
        })
    };
};

app.get("/", (req, res) => {
    res.json({
        message: "Backend is running"
    });
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
// Uploaded files are not publicly served: ownership and authorized download
// policies are not modeled yet.
app.use('/api/users', userRoutes);

app.use('/api/auth', authRoutes);

app.use('/api/students', studentRoutes);

app.use("/api/academic-years", academicYearRoutes);
app.use("/api/classes", classRoute);
app.use("/api/sections", sectionRoute);
app.use("/api/organizational-units", organizationalUnitRoute);
app.use("/api/departments", departmentRoute);
app.use("/api/programs", programRoute);

app.use(errorHandler);

if (require.main === module) {
    startServer().catch((error) => {
        const knownCategories = new Set(["RuntimeConfigurationError", "MongoConnectionError", "RequiredIndexReadinessError"]);
        const category = knownCategories.has(error?.name) ? error.name : "StartupError";
        console.error("Backend startup failed:", error);
        process.exit(1);
    });
}

module.exports = { app, startServer };
