const { createEndpoint } = require('../../lib/http');
const { handleRegister } = require('../../lib/handlers/authHandlers');
exports.handler = createEndpoint(handleRegister);
