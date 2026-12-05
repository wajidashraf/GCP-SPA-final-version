import { app } from '@azure/functions';
import { createRequestSlaHandler } from '../sla/requestHandlers.js';
app.http('slaRequestSummaries', { methods: ['POST'], authLevel: 'anonymous', route: 'sla/requests', handler: createRequestSlaHandler() });
