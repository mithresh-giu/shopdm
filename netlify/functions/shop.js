const { createEndpoint } = require('../../lib/http');
const { handleShop } = require('../../lib/handlers/sellerHandlers');
exports.handler = createEndpoint(handleShop);
