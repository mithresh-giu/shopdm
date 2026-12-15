const { createEndpoint } = require('../../lib/http');
const { handleLogout } = require('../../lib/handlers/authHandlers');
exports.handler = createEndpoint(handleLogout);
