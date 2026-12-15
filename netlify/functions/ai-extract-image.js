const { createEndpoint } = require('../../lib/http');
const { handleExtractImage } = require('../../lib/handlers/aiHandlers');
exports.handler = createEndpoint(handleExtractImage);
