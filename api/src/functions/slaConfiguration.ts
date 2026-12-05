import { app } from '@azure/functions';
import { createSlaConfigurationHandler } from '../sla/configurationHandler.js';

app.http('slaConfiguration', {
  methods: ['GET', 'POST'], authLevel: 'anonymous', route: 'sla/configuration',
  handler: createSlaConfigurationHandler(),
});
