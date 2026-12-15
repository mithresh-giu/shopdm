const { createEndpoint } = require('../../lib/http');
const { handleResendVerification } = require('../../lib/handlers/authHandlers');
exports.handler = createEndpoint(handleResendVerification);
