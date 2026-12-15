const { createEndpoint } = require('../../lib/http');
const { handleOrders } = require('../../lib/handlers/sellerHandlers');
exports.handler = createEndpoint(handleOrders);
