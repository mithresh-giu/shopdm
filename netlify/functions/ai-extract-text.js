const { createEndpoint } = require('../../lib/http');
const { handleExtractText } = require('../../lib/handlers/aiHandlers');
exports.handler = createEndpoint(handleExtractText);
