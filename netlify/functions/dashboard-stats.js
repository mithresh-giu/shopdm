const { createEndpoint } = require('../../lib/http');
const { handleDashboardStats } = require('../../lib/handlers/sellerHandlers');
exports.handler = createEndpoint(handleDashboardStats);
