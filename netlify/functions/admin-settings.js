const { createEndpoint } = require('../../lib/http');
const { handleAdminSettings } = require('../../lib/handlers/adminHandlers');
exports.handler = createEndpoint(handleAdminSettings);
