import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../../lib/api";
import { fmtAgo, hostOf } from "../../lib/format";
import { useApi } from "../../lib/hooks";
import { useRefresh } from "../../lib/refresh";
import type {
  AdapterInfo,
  Credential,
  CredentialStatus,
  Provider,
} from "../../lib/types";
import { useConfirm } from "../../components/ConfirmProvider";
import { useToast } from "../../components/ToastProvider";
import { Icon } from "../../components/Icon";
import { Select } from "../../components/Select";
import {
  Badge,
  Button,
  CopyButton,
  EmptyState,
  ErrorState,
  Section,
  Skeleton,
  StatusPill,
  statusTone,
} from "../../components/ui";

interface ProviderGroup {
  providerId: string;
  displayName: string;
  baseUrl?: string | null;
  enabled: boolean;
  kind?: "llm" | "tool";
  keys: Credential[];
  activeCount: number;
  invalidCount: number;
}

function KeyCatalogRow({
  credential,
  onReload,
}: {
  credential: Credential;
  onReload: () => void;
}) {
  const confirm = useConfirm();
  const { notify } = useToast();
  const [editingLabel, setEditingLabel] = useState(false);
  const [labelValue, setLabelValue] = useState(credential.label ?? "");

  const saveLabel = async () => {
    try {
      await api.patch(`/api/credentials/${encodeURIComponent(credential.id)}`, {
        label: labelValue.trim() || null,
      });
      notify("Label saved", "ok");
      setEditingLabel(false);
      onReload();
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    }
  };

  const toggleStatus = async () => {
    try {
      const next = credential.status === "active" ? "disabled" : "active";
      await api.patch(`/api/credentials/${encodeURIComponent(credential.id)}`, {
        status: next,
      });
      notify(`Key ${next}`, "ok");
      onReload();
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    }
  };

  const remove = async () => {
    const ok = await confirm({
      title: "Delete key",
      message: `Delete ${credential.label ? `${credential.label} (${credential.id})` : credential.id}? Quotas, health and usage for this key are removed.`,
      confirmLabel: "Delete key",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.del(`/api/credentials/${encodeURIComponent(credential.id)}`);
      notify("Key deleted", "ok");
      onReload();
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error), "error");
    }
  };

  return (
    <tr>
      <td>
        {editingLabel ? (
          <form
            className="key-label-form"
            onSubmit={(event) => {
              event.preventDefault();
              void saveLabel();
            }}
          >
            <input
              value={labelValue}
              onChange={(event) => setLabelValue(event.target.value)}
              placeholder="label"
              autoFocus
            />
            <button type="submit" className="copy-btn" aria-label="Save label">
              <Icon name="check" size={13} />
            </button>
            <button
              type="button"
              className="copy-btn"
              aria-label="Cancel label edit"
              onClick={() => {
                setEditingLabel(false);
                setLabelValue(credential.label ?? "");
              }}
            >
              <Icon name="x" size={13} />
            </button>
          </form>
        ) : (
          <button
            type="button"
            className="key-label-btn"
            onClick={() => {
              setLabelValue(credential.label ?? "");
              setEditingLabel(true);
            }}
            title="Click to edit label"
          >
            {credential.label ? (
              <span>{credential.label}</span>
            ) : (
              <span className="muted">unlabeled</span>
            )}
          </button>
        )}
      </td>
      <td>
        <span className="row" style={{ gap: 4 }}>
          <span className="cell-mono">{credential.id}</span>
          <CopyButton value={credential.id} compact />
        </span>
      </td>
      <td className="cell-mono cell-muted">{credential.accountId}</td>
      <td>
        <StatusPill tone={statusTone(credential.status)}>
          {credential.status}
        </StatusPill>
      </td>
      <td
        className="cell-muted small"
        title={credential.lastValidatedAt ?? undefined}
      >
        {credential.lastValidatedAt
          ? fmtAgo(credential.lastValidatedAt)
          : "never"}
      </td>
      <td className="cell-actions">
        <div className="key-actions">
          <button
            type="button"
            className="copy-btn"
            onClick={() => {
              setLabelValue(credential.label ?? "");
              setEditingLabel(true);
            }}
          >
            rename
          </button>
          <button
            type="button"
            className="copy-btn"
            onClick={() => void toggleStatus()}
          >
            {credential.status === "active" ? "disable" : "enable"}
          </button>
          <button
            type="button"
            className="copy-btn"
            onClick={() => void remove()}
            aria-label="Delete key"
          >
            <Icon name="trash" size={13} />
          </button>
        </div>
      </td>
    </tr>
  );
}

export function KeyCatalog({
  onAddForProvider,
}: {
  onAddForProvider?: (providerId: string) => void;
}) {
  const { bump } = useRefresh();
  const credentials = useApi<Credential[]>("/api/credentials");
  const providers = useApi<Provider[]>("/api/providers");
  const adapters = useApi<AdapterInfo[]>("/api/adapters");

  const [query, setQuery] = useState("");
  const [providerFilter, setProviderFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState<"" | CredentialStatus>("");
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());

  const error = credentials.error || providers.error || adapters.error;
  const loading = [credentials, providers, adapters].some(
    (state) => state.loading && !state.data,
  );

  const providersById = useMemo(() => {
    const map = new Map<string, Provider>();
    for (const provider of providers.data ?? []) {
      map.set(provider.id, provider);
    }
    return map;
  }, [providers.data]);

  const adaptersById = useMemo(() => {
    const map = new Map<string, AdapterInfo>();
    for (const adapter of adapters.data ?? []) {
      map.set(adapter.id, adapter);
    }
    return map;
  }, [adapters.data]);

  const allCredentials = useMemo(
    () => credentials.data ?? [],
    [credentials.data],
  );

  const providerFilterOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const cred of allCredentials) {
      counts.set(cred.providerId, (counts.get(cred.providerId) ?? 0) + 1);
    }
    const items = [...counts.entries()]
      .map(([id, count]) => {
        const provider = providersById.get(id);
        const adapter = adaptersById.get(id);
        const label = provider?.displayName || adapter?.displayName || id;
        return {
          value: id,
          label: `${label} (${count})`,
          hint: id,
        };
      })
      .sort((a, b) =>
        a.label.localeCompare(b.label, undefined, { sensitivity: "base" }),
      );
    return [{ value: "", label: "All providers" }, ...items];
  }, [allCredentials, providersById, adaptersById]);

  const groups = useMemo<ProviderGroup[]>(() => {
    const needle = query.trim().toLowerCase();
    const byProvider = new Map<string, Credential[]>();

    for (const cred of allCredentials) {
      if (providerFilter && cred.providerId !== providerFilter) continue;
      if (statusFilter && cred.status !== statusFilter) continue;

      const provider = providersById.get(cred.providerId);
      const adapter = adaptersById.get(cred.providerId);
      if (needle) {
        const haystack =
          `${cred.label ?? ""} ${cred.id} ${cred.accountId} ${cred.providerId} ${provider?.displayName ?? ""} ${adapter?.displayName ?? ""}`.toLowerCase();
        if (!haystack.includes(needle)) continue;
      }

      const list = byProvider.get(cred.providerId);
      if (list) list.push(cred);
      else byProvider.set(cred.providerId, [cred]);
    }

    return [...byProvider.entries()]
      .map(([providerId, keys]) => {
        const provider = providersById.get(providerId);
        const adapter = adaptersById.get(providerId);
        const sortedKeys = [...keys].sort((a, b) => {
          const al = a.label?.trim() || "\uffff";
          const bl = b.label?.trim() || "\uffff";
          return (
            al.localeCompare(bl, undefined, { sensitivity: "base" }) ||
            a.id.localeCompare(b.id)
          );
        });
        return {
          providerId,
          displayName:
            provider?.displayName || adapter?.displayName || providerId,
          baseUrl: provider?.baseUrl ?? adapter?.baseUrl,
          enabled: provider ? provider.enabled : true,
          kind: adapter?.kind,
          keys: sortedKeys,
          activeCount: sortedKeys.filter((k) => k.status === "active").length,
          invalidCount: sortedKeys.filter((k) => k.status === "invalid").length,
        };
      })
      .sort((a, b) =>
        a.displayName.localeCompare(b.displayName, undefined, {
          sensitivity: "base",
        }),
      );
  }, [
    allCredentials,
    providerFilter,
    statusFilter,
    query,
    providersById,
    adaptersById,
  ]);

  const visibleKeyCount = useMemo(
    () => groups.reduce((sum, group) => sum + group.keys.length, 0),
    [groups],
  );

  const allCollapsed =
    groups.length > 0 &&
    groups.every((group) => collapsed.has(group.providerId));

  const toggleGroup = (providerId: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(providerId)) next.delete(providerId);
      else next.add(providerId);
      return next;
    });
  };

  const toggleAllGroups = () => {
    if (allCollapsed) {
      setCollapsed(new Set());
    } else {
      setCollapsed(new Set(groups.map((group) => group.providerId)));
    }
  };

  const clearFilters = () => {
    setQuery("");
    setProviderFilter("");
    setStatusFilter("");
  };

  const reloadAll = () => {
    credentials.reload();
    providers.reload();
    bump();
  };

  return (
    <Section
      title={`API keys by provider (${visibleKeyCount})`}
      description={
        allCredentials.length
          ? `${allCredentials.length} stored keys across ${Math.max(0, providerFilterOptions.length - 1)} providers. Click any label to rename it.`
          : "Stored keys appear here grouped by provider."
      }
      actions={
        groups.length > 1 ? (
          <Button size="sm" variant="ghost" onClick={toggleAllGroups}>
            {allCollapsed ? "Expand all" : "Collapse all"}
          </Button>
        ) : undefined
      }
    >
      {error && <ErrorState message={error} onRetry={reloadAll} />}

      {loading ? (
        <Skeleton rows={6} />
      ) : allCredentials.length === 0 ? (
        <EmptyState
          title="No API keys stored"
          message="Use the form above to store your first provider API key."
          icon="key"
        />
      ) : (
        <>
          <div className="filters-bar">
            <label className="field field--search">
              <span className="field__label">Search</span>
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="label, key id, account, provider…"
              />
            </label>
            <label className="field">
              <span className="field__label">Provider</span>
              <Select
                value={providerFilter}
                onChange={setProviderFilter}
                options={providerFilterOptions}
              />
            </label>
            <label className="field">
              <span className="field__label">Status</span>
              <Select
                value={statusFilter}
                onChange={(value) =>
                  setStatusFilter(value as "" | CredentialStatus)
                }
                options={[
                  { value: "", label: "All statuses" },
                  { value: "active", label: "active" },
                  { value: "disabled", label: "disabled" },
                  { value: "invalid", label: "invalid" },
                ]}
              />
            </label>
          </div>

          {groups.length === 0 ? (
            <EmptyState
              title="No matching API keys"
              message="No keys match the current search or filter."
              action={
                <Button size="sm" variant="secondary" onClick={clearFilters}>
                  Clear filters
                </Button>
              }
              icon="search"
            />
          ) : (
            <div className="route-groups">
              {groups.map((group) => {
                const isOpen = !collapsed.has(group.providerId);
                const countTone =
                  group.activeCount === group.keys.length
                    ? "ok"
                    : group.activeCount === 0
                      ? "bad"
                      : "warn";

                return (
                  <div className="route-group" key={group.providerId}>
                    <div className="route-group__head">
                      <button
                        type="button"
                        className="copy-btn"
                        onClick={() => toggleGroup(group.providerId)}
                        aria-label={
                          isOpen
                            ? `Collapse ${group.displayName}`
                            : `Expand ${group.displayName}`
                        }
                      >
                        <Icon
                          name={isOpen ? "chevron-down" : "chevron-right"}
                          size={13}
                        />
                      </button>

                      <div className="route-group__title">
                        <Link
                          to={`/providers/${encodeURIComponent(group.providerId)}`}
                        >
                          {group.displayName}
                        </Link>
                        <span className="mono">{group.providerId}</span>
                        {group.baseUrl && (
                          <span className="muted small">
                            · {hostOf(group.baseUrl)}
                          </span>
                        )}
                      </div>

                      <div className="route-group__meta">
                        {group.kind && (
                          <Badge
                            tone={group.kind === "tool" ? "accent" : "neutral"}
                          >
                            {group.kind}
                          </Badge>
                        )}
                        {!group.enabled && (
                          <StatusPill tone="warn">provider disabled</StatusPill>
                        )}
                        <Badge tone={countTone}>
                          {group.activeCount}/{group.keys.length} active
                        </Badge>
                        {group.invalidCount > 0 && (
                          <Badge tone="bad">{group.invalidCount} invalid</Badge>
                        )}
                        {onAddForProvider && (
                          <button
                            type="button"
                            className="btn btn--ghost btn--sm"
                            onClick={() => onAddForProvider(group.providerId)}
                          >
                            <Icon name="plus" size={13} />
                            Add key
                          </button>
                        )}
                        <Link
                          className="btn btn--ghost btn--sm"
                          to={`/providers/${encodeURIComponent(group.providerId)}`}
                        >
                          Manage
                        </Link>
                      </div>
                    </div>

                    {isOpen && (
                      <div className="route-group__body">
                        <table className="data-table">
                          <thead>
                            <tr>
                              <th>Label</th>
                              <th>Key ID</th>
                              <th>Account</th>
                              <th>Status</th>
                              <th>Validated</th>
                              <th />
                            </tr>
                          </thead>
                          <tbody>
                            {group.keys.map((credential) => (
                              <KeyCatalogRow
                                key={credential.id}
                                credential={credential}
                                onReload={reloadAll}
                              />
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </Section>
  );
}
