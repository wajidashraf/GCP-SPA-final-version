import { app } from '@azure/functions';
import { createFreshWorkflowRequestHandler, createFreshWorkflowSignaturesHandler } from '../sla/workflowReadHandlers.js';

app.http('freshWorkflowRequest', { methods: ['POST'], authLevel: 'anonymous', route: 'sla/request', handler: createFreshWorkflowRequestHandler() });
app.http('freshWorkflowSignatures', { methods: ['POST'], authLevel: 'anonymous', route: 'sla/signatures', handler: createFreshWorkflowSignaturesHandler() });
