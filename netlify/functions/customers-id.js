const { createEndpoint } = require('../../lib/http');
const { handleCustomerById } = require('../../lib/handlers/sellerHandlers');
exports.handler = createEndpoint(handleCustomerById);
