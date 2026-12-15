const { createEndpoint } = require('../../lib/http');
const { handlePhoneVerify } = require('../../lib/handlers/authHandlers');
exports.handler = createEndpoint(handlePhoneVerify);
