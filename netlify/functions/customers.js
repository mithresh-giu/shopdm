const { createEndpoint } = require('../../lib/http');
const { handleCustomers } = require('../../lib/handlers/sellerHandlers');
exports.handler = createEndpoint(handleCustomers);
