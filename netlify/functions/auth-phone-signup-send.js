const { createEndpoint } = require('../../lib/http');
const { handleSignupPhoneSend } = require('../../lib/handlers/authHandlers');
exports.handler = createEndpoint(handleSignupPhoneSend);
