// Pure UI resolver handlers (confluence:contentBylineItem + jira:issuePanel).
// Extracted from src/resolver.js so tests can verify IDOR/auth/stale behavior without @forge/resolver.

function apiError(e, what) {
  const status = Number(e?.status) || Number(/HTTP (\d{3})/.exec(String(e?.message ?? ''))?.[1]) || 0;
  let message = `Couldn't ${what}. Try again in a moment.`;
  if (status === 401 || status === 403) message = `You don't have permission to ${what}. Ask a space or project admin for access.`;
  else if (status === 404) message = `Couldn't ${what}: the page or work item was not found.`;
  return { error: 'API_ERROR', status, message };
}

/**
 * @param {{ client: object, store: object, actions: object, share: object }} opts
 */
export function createUiResolverHandlers({ client, store, actions, share }) {
  const shareCtx = (req) => ({ ...(req?.context ?? {}), accountId: req?.context?.accountId ?? null, siteUrl: req?.context?.siteUrl });

  return {
    /** Read the stored full report after verifying caller read permission on the target page/issue. */
    async getStatus(req) {
      const ext = req?.context?.extension ?? {};
      const contentId = ext?.content?.id ? String(ext.content.id) : null;
      const issueKey = ext?.issue?.key ? String(ext.issue.key) : null;
      if (contentId) {
        let meta = null;
        if (client) {
          try {
            meta = typeof client.getConfluencePageMeta === 'function'
              ? await client.getConfluencePageMeta(contentId)
              : await client.getConfluencePage(contentId);
          } catch (e) {
            return apiError(e, 'read this page');
          }
        }
        const stored = await store.getResult('confluence', contentId);
        if (!stored) return null;
        const currentVersion = meta?.version ?? null;
        return currentVersion != null ? { ...stored, currentVersion } : stored;
      }
      if (issueKey) {
        if (client) {
          try {
            if (typeof client.getJiraLabels === 'function') await client.getJiraLabels(issueKey);
            else if (typeof client.getJiraIssue === 'function') await client.getJiraIssue(issueKey);
          } catch (e) {
            return apiError(e, 'read this work item');
          }
        }
        return store.getResult('jira', issueKey);
      }
      return null;
    },

    /** Re-run verification for the item in context (manual trigger: recorded as 'manual' in the audit trail). */
    async verifyNow(req) {
      const ext = req?.context?.extension ?? {};
      const what = ext?.issue?.key ? 'verify this work item' : 'verify this page';
      try {
        return await actions.verifyContent(req?.payload ?? {}, { ...(req?.context ?? {}), trigger: 'manual' });
      } catch (e) {
        return apiError(e, what);
      }
    },

    /** Post the report back to the item in context (Confluence comment or Jira comment + label). */
    async postReport(req) {
      const ext = req?.context?.extension ?? {};
      if (ext?.content?.id) {
        try {
          return await actions.postConfluenceReport(req?.payload ?? {}, req?.context ?? {});
        } catch (e) {
          return apiError(e, 'post the report to this page');
        }
      }
      if (ext?.issue?.key) {
        try {
          return await actions.postJiraReport(req?.payload ?? {}, req?.context ?? {});
        } catch (e) {
          return apiError(e, 'post the report to this work item');
        }
      }
      return { error: 'NO_TARGET', message: 'Open this panel on a Confluence page or Jira work item.' };
    },

    exportReport: (req) => share.exportReport(req?.payload ?? {}, shareCtx(req)),
    getShareLink: (req) => share.getShareLink(req?.payload ?? {}, shareCtx(req)),
    publishReportPage: (req) => share.publishReportPage(req?.payload ?? {}, shareCtx(req)),
    forwardReport: (req) => share.forwardReport(req?.payload ?? {}, shareCtx(req)),
  };
}
