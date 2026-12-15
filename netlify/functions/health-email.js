const { createEndpoint } = require('../../lib/http');
const { handleEmailHealth } = require('../../lib/handlers/emailHealthHandler');
exports.handler = createEndpoint(handleEmailHealth);
