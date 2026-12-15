const { createEndpoint } = require('../../lib/http');
const { handleForgotPassword } = require('../../lib/handlers/authHandlers');
exports.handler = createEndpoint(handleForgotPassword);
