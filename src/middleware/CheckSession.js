import getSessionId from '../utils/SapLogin.js';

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
