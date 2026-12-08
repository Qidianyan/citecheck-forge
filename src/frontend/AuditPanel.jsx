// UI Kit panel: the CiteCheck verification audit trail (DynamicTable) + CSV export.
// Component only — the app shell mounts it; no ForgeReconciler.render here.
// UI Kit cannot write files, so the export renders the CSV into a CodeBlock with copy instructions.

import React, { useCallback, useEffect, useState } from 'react';
import {
  Text, DynamicTable, ButtonGroup, CodeBlock, EmptyState, LoadingButton, Stack, Inline, Heading, SectionMessage, Spinner,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { toAuditModel } from './auditModel.js';
import { toTable } from './panelModel.js';

const LIST_LIMIT = 100;
const CSV_MAX = 5000;

/** @param {string} name @param {any} [payload] @returns {Promise<any>} */
async function callAdmin(name, payload) {
  /** @type {any} */
  const out = await invoke(name, payload);
  if (out && typeof out === 'object' && out.error) throw new Error(out.message || out.error);
  return out;
}

export default function AuditPanel() {
  const [rows, setRows] = useState(null);
  const [cursor, setCursor] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [csv, setCsv] = useState(null);
  const [error, setError] = useState(null);

  const loadFirst = useCallback(async () => {
    setRefreshing(true);
    setError(null);
    try {
      const res = await callAdmin('auditList', { limit: LIST_LIMIT });
      setRows(Array.isArray(res?.results) ? res.results : []);
      setCursor(res?.cursor ?? null);
    } catch (e) {
      setError(e?.message ?? String(e));
      setRows((r) => (r === null ? [] : r));
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => { void loadFirst(); }, [loadFirst]);

  const onLoadMore = useCallback(async () => {
    if (!cursor) return;
    setLoadingMore(true);
    setError(null);
    try {
      const res = await callAdmin('auditList', { limit: LIST_LIMIT, cursor });
      const nextRows = Array.isArray(res?.results) ? res.results : [];
      setRows((prev) => [...(prev ?? []), ...nextRows]);
      setCursor(res?.cursor ?? null);
    } catch (e) {
      setError(e?.message ?? String(e));
    } finally {
      setLoadingMore(false);
    }
  }, [cursor]);

  const onExportCsv = useCallback(async () => {
    setExporting(true);
    setError(null);
    try {
      const res = await callAdmin('auditCsv', { max: CSV_MAX });
      setCsv(res?.csv ?? '');
    } catch (e) {
      setError(e?.message ?? String(e));
    } finally {
      setExporting(false);
    }
  }, []);

  const vm = toAuditModel(rows ?? []);

  return (
    <Stack space="space.200">
      <Heading size="small">CiteCheck verification audit</Heading>

      {error ? (
        <SectionMessage title="Could not load the audit trail" appearance="error">
          <Text>{error}</Text>
        </SectionMessage>
      ) : null}

      <Inline>
        <ButtonGroup>
          <LoadingButton isLoading={exporting} onClick={onExportCsv}>Export CSV</LoadingButton>
          <LoadingButton isLoading={refreshing} onClick={loadFirst}>Refresh</LoadingButton>
          {cursor ? <LoadingButton isLoading={loadingMore} onClick={onLoadMore}>Load more</LoadingButton> : null}
        </ButtonGroup>
      </Inline>

      {rows !== null && vm.rows.length > 0 ? (
        <DynamicTable {...toTable(vm.head, vm.rows)} rowsPerPage={20} />
      ) : (
        rows === null ? <Spinner label="Loading audit trail" /> : <EmptyState header="No checks recorded yet" description="Every citation check and every share appears here, with who ran it and what was flagged." />
      )}

      <Text>{vm.footer}</Text>

      {csv !== null ? (
        <Stack space="space.100">
          <Text>
            CSV export ready. Select the text below and paste it into a spreadsheet or a .csv file.
          </Text>
          <CodeBlock text={csv} language="text" />
        </Stack>
      ) : null}
    </Stack>
  );
}
