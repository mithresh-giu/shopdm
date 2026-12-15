const { createEndpoint } = require('../../lib/http');
const { handleHealth } = require('../../lib/handlers/authHandlers');
exports.handler = createEndpoint(handleHealth);
