import getSessionId from '../utils/SapLogin.js';

// Telecaller is single-SAP (Ashva). dbType arg is kept for parity with the
// chesa_api_gateway signature so controllers can be lifted unchanged later.
const checkSession = (dbType = 'ashva_live') => {
  return async (req, res, next) => {
    try {
      req.session_id = await getSessionId(dbType);
      req.dbType = dbType;
      next();
    } catch (error) {
      res.status(500).json({
        success: false,
        error: 'SAP Session Error',
        database: dbType,
        details: error.message,
      });
    }
  };
};

export default checkSession;
