const { createEndpoint } = require('../../lib/http');
const { handlePhoneSetup } = require('../../lib/handlers/authHandlers');
exports.handler = createEndpoint(handlePhoneSetup);
