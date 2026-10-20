const adminOnly = (req, res, next) => {
    // Kept as a compatibility export only. Legacy role labels are not grants.
    return res.status(403).json({ message: "Legacy admin authorization is disabled" });
};

module.exports = adminOnly;
