const { createEndpoint } = require('../../lib/http');
const { handleOrderById } = require('../../lib/handlers/sellerHandlers');
exports.handler = createEndpoint(handleOrderById);
