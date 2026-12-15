const { createEndpoint } = require('../../lib/http');
const { handleLogin } = require('../../lib/handlers/authHandlers');
exports.handler = createEndpoint(handleLogin);
