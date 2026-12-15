const { createEndpoint } = require('../../lib/http');
const { handleResetPassword } = require('../../lib/handlers/authHandlers');
exports.handler = createEndpoint(handleResetPassword);
