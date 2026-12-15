const { createEndpoint } = require('../../lib/http');
const { handleOrderStatus } = require('../../lib/handlers/sellerHandlers');
exports.handler = createEndpoint(handleOrderStatus);
