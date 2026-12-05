import { app } from '@azure/functions';
import { createRequestActionHandler } from '../sla/requestHandlers.js';
app.http('slaRequestActions', { methods: ['POST'], authLevel: 'anonymous', route: 'sla/actions', handler: createRequestActionHandler() });
