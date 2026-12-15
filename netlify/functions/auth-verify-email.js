const { createEndpoint } = require('../../lib/http');
const { handleVerifyEmail } = require('../../lib/handlers/authHandlers');
exports.handler = createEndpoint(handleVerifyEmail);
