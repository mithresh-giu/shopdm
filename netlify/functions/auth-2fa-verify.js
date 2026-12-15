const { createEndpoint } = require('../../lib/http');
const { handleTwoFactorVerify } = require('../../lib/handlers/authHandlers');
exports.handler = createEndpoint(handleTwoFactorVerify);
