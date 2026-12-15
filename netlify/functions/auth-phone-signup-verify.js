const { createEndpoint } = require('../../lib/http');
const { handleSignupPhoneVerify } = require('../../lib/handlers/authHandlers');
exports.handler = createEndpoint(handleSignupPhoneVerify);
