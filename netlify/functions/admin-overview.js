const { createEndpoint } = require('../../lib/http');
const { handleAdminOverview } = require('../../lib/handlers/adminHandlers');
exports.handler = createEndpoint(handleAdminOverview);
