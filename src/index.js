// Forge entry point: interactive Rovo/MCP/UI handlers run strictly asUser(), while background
// product triggers and the async recheck consumer run asApp() because Forge event invocations have
// no interactive user session. Client and store are created lazily so tests run without @forge/*.

import { createAtlassianClient } from './handlers/atlassian.js';
import { createStore } from './handlers/store.js';
import { createActions } from './handlers/actions.js';
import { createEventHandlers } from './triggers/events.js';
import { createAuditStore } from './audit/auditStore.js';
import { createOrgSourceStore } from './orgsources/store.js';
import { createShareActions } from './share/shareActions.js';
import { createRovoShareActions } from './share/rovo.js';

const userClient = createAtlassianClient({ mode: 'user' });
const appClient = createAtlassianClient({ mode: 'app' });
const store = createStore();
const audit = createAuditStore();
const orgStore = createOrgSourceStore();
const actions = createActions({ client: userClient, store, audit, orgStore });
const eventActions = createActions({ client: appClient, store, audit, orgStore });
const events = createEventHandlers({ actions: eventActions, store, client: appClient, audit });
const rovoShare = createRovoShareActions(createShareActions({ client: userClient, store, audit }));

export const extractCitations = actions.extractCitations;
export const verifyCitation = actions.verifyCitation;
export const verifyContent = actions.verifyContent;
export const listSources = actions.listSources;
export const listRegisteredOrgPolicies = actions.listRegisteredOrgPolicies;
export const postConfluenceReport = actions.postConfluenceReport;
export const postJiraReport = actions.postJiraReport;
export const shareReport = (payload, context) => rovoShare.shareReport(payload, context);
export const exportReport = (payload, context) => rovoShare.exportReport(payload, context);

// Forge events: product triggers and the async re-check consumer.
export const onConfluenceUpdated = (event, context) => events.onConfluenceUpdated(event, context);
export const onJiraUpdated = (event, context) => events.onJiraUpdated(event, context);
export const recheckConsumer = (event, context) => events.consumer(event, context);

export { handler as uiResolver } from './resolver.js';
export { handler as adminResolver } from './adminResolver.js';
