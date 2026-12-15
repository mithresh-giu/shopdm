const { createEndpoint } = require('../../lib/http');
const { handleAdminLogs } = require('../../lib/handlers/adminHandlers');
exports.handler = createEndpoint(handleAdminLogs);
