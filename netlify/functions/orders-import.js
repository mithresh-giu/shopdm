const { createEndpoint } = require('../../lib/http');
const { handleImportOrders } = require('../../lib/handlers/sellerHandlers');
exports.handler = createEndpoint(handleImportOrders);
