const buildStudentReadFilter = ({ studentId, userId, ownOnly }) => ownOnly
    ? {
        _id: studentId,
        linkedUser: userId,
        identityVerifiedAt: { $type: "date" },
        identityVerifiedBy: { $type: "objectId" }
    }
    : { _id: studentId };

module.exports = { buildStudentReadFilter };
