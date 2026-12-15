const { createEndpoint } = require('../../lib/http');
const { handleTwoFactorToggle } = require('../../lib/handlers/authHandlers');
exports.handler = createEndpoint(handleTwoFactorToggle);
