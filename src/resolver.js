// Rovo UI resolver (confluence:contentBylineItem + jira:issuePanel).
// @forge/resolver is only available inside the Forge runtime, so this module — not the actions — imports it.
// Tests exercise src/resolverDefs.js directly without pulling in @forge/resolver.

import Resolver from '@forge/resolver';
import { createAtlassianClient } from './handlers/atlassian.js';
import { createStore } from './handlers/store.js';
import { createActions } from './handlers/actions.js';
import { createAuditStore } from './audit/auditStore.js';
import { createOrgSourceStore } from './orgsources/store.js';
import { createShareActions } from './share/shareActions.js';
import { createUiResolverHandlers } from './resolverDefs.js';

const client = createAtlassianClient();
const store = createStore();
const audit = createAuditStore();
const actions = createActions({ client, store, audit, orgStore: createOrgSourceStore() });
const share = createShareActions({ client, store, audit });
const defs = createUiResolverHandlers({ client, store, actions, share });

const resolver = new Resolver();
resolver.define('getStatus', defs.getStatus);
resolver.define('verifyNow', defs.verifyNow);
resolver.define('postReport', defs.postReport);
resolver.define('exportReport', defs.exportReport);
resolver.define('getShareLink', defs.getShareLink);
resolver.define('publishReportPage', defs.publishReportPage);
resolver.define('forwardReport', defs.forwardReport);

// Audit list / CSV export live on the admin-only resolver (src/adminResolver.js).
export const handler = resolver.getDefinitions();
