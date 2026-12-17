import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';

import type {
  AdminMonitor,
  AdminPluginMonitorAction,
  HomepageMonitorCard,
  UptimeRatingLevel,
} from '../api/types';
import { adminIncidentDetailPath } from '../app/adminPaths';
import { useI18n } from '../app/I18nContext';
import { statusLabel } from '../i18n/labels';
import { cn } from './ui';

export type MonitorRowMetrics = {
  card: HomepageMonitorCard;
  uptimeToday: number | null;
  uptime30d: number | null;
  p95: number | null;
};

export type MonitorIncidentFlag = {
  id: number;
  title: string;
};

/** The stored label of the default group; monitors with no group land here. */
export const DEFAULT_GROUP_LABEL = 'Ungrouped';

const MONITOR_GROUP_DRAG_TYPE = 'application/x-uptimer-monitor-group';

/** The reference disables Rename and Remove on the default group. */
function isDefaultGroup(groupLabel: string): boolean {
  return groupLabel === DEFAULT_GROUP_LABEL;
}

type MonitorListProps = {
  monitors: AdminMonitor[];
  metricsById: Map<number, MonitorRowMetrics>;
  incidentsByMonitorId?: Map<number, MonitorIncidentFlag>;
  groupMode: 'grouped' | 'flat';
  groupLabelOf: (monitor: AdminMonitor) => string;
  groupLabelText: (label: string) => string;
  groupCounts: Map<string, number>;
  selectedIds: Set<number>;
  bulkBusy: boolean;
  ratingLevel: UptimeRatingLevel;
  timeZone: string;
  /** Shown for monitors that inherit the site-wide state thresholds. */
  stateThresholdDefaults?: { failuresToDownFromUp: number; successesToUpFromDown: number };
  testingMonitorId: number | null;
  /** Selection is a mode, not a side effect: checkboxes only render while it is on. */
  selectionMode: boolean;
  onToggleSelect: (id: number) => void;
  /** Group header controls mirror the reference: sort, create, and a group menu. */
  onCreateInGroup?: (groupLabel: string) => void;
  onRenameGroup?: (groupLabel: string) => void;
  onRemoveGroup?: (groupLabel: string) => void;
  /** Row menu "Create group": opens the group dialog from the list. */
  onCreateGroup?: (monitor: AdminMonitor) => void;
  onEnterSelectionMode?: () => void;
  onCancelSelectionMode?: () => void;
  sortControl?: ReactNode;
  /** Group headers double as drag handles, like the reference. */
  onReorderGroup?: (sourceLabel: string, targetLabel: string) => void;
  onOpen: (monitor: AdminMonitor) => void;
  onTest: (monitor: AdminMonitor) => void;
  onTogglePause: (monitor: AdminMonitor) => void;
  onEdit: (monitor: AdminMonitor) => void;
  onDelete: (monitor: AdminMonitor) => void;
  /** Plugin-provided entries for the row menu (keyed by plugin); [] hides the section. */
  pluginMonitorActions?: AdminPluginMonitorAction[];
  onRunPluginAction?: (pluginId: string, actionKey: string, monitor: AdminMonitor) => void;
  /** Actions that declare a form open a dialog instead of running straight away. */
  onConfigurePluginAction?: (action: AdminPluginMonitorAction, monitor: AdminMonitor) => void;
  /** Row menu actions from the reference: incidents, duplicate, test alert, group. */
  onViewIncidents: (monitor: AdminMonitor) => void;
  onDuplicate: (monitor: AdminMonitor) => void;
  onSendTestAlert: (monitor: AdminMonitor) => void;
  onDuplicatePending?: (monitor: AdminMonitor) => boolean;
  /** Opens the create form from the list header and group actions. */
  footer?: ReactNode;
};

/** Row overflow menu; closes on outside click, Escape, or after an action. */
export function RowMenu({
  label,
  children,
  buttonClassName = 'h-7 w-7',
  hidden = false,
}: {
  label: string;
  children: (close: () => void) => ReactNode;
  buttonClassName?: string;
  hidden?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [menuPosition, setMenuPosition] = useState<{
    top: number;
    left: number;
    maxHeight: number;
  } | null>(null);
  const ref = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (hidden) setOpen(false);
  }, [hidden]);

  useEffect(() => {
    if (!open || hidden) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (ref.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, hidden]);

  useLayoutEffect(() => {
    if (!open || hidden) {
      setMenuPosition(null);
      return;
    }

    const updatePosition = () => {
      const button = buttonRef.current;
      const menu = menuRef.current;
      if (!button || !menu) return;

      const anchor = button.getBoundingClientRect();
      const menuWidth = menu.offsetWidth || 190;
      const maxHeight = Math.max(120, window.innerHeight - 16);
      const menuHeight = Math.min(menu.scrollHeight, maxHeight);
      const fitsBelow = anchor.bottom + 4 + menuHeight <= window.innerHeight - 8;
      const fitsAbove = anchor.top - 4 - menuHeight >= 8;
      const openAbove = !fitsBelow && fitsAbove;
      const top = openAbove
        ? anchor.top - menuHeight - 4
        : Math.min(window.innerHeight - menuHeight - 8, anchor.bottom + 4);
      const left = Math.max(
        8,
        Math.min(window.innerWidth - menuWidth - 8, anchor.right - menuWidth),
      );

      setMenuPosition({ top, left, maxHeight });
    };

    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, hidden]);

  if (hidden) return null;

  return (
    <div ref={ref} className="relative">
      <button
        ref={buttonRef}
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          setOpen((previous) => !previous);
        }}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={label}
        className={cn('ui-icon-btn ui-monitor-row-menu-button', buttonClassName)}
      >
        <svg
          className="h-4 w-4"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.7}
          aria-hidden
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M6.75 12a.75.75 0 11-1.5 0 .75.75 0 011.5 0zM12.75 12a.75.75 0 11-1.5 0 .75.75 0 011.5 0zM18.75 12a.75.75 0 11-1.5 0 .75.75 0 011.5 0z"
          />
        </svg>
      </button>
      {open
        ? createPortal(
            <div
              ref={menuRef}
              role="menu"
              className="animate-fade-in ui-panel fixed z-[100] w-[190px] overflow-y-auto p-1"
              style={{
                top: menuPosition?.top ?? 0,
                left: menuPosition?.left ?? 0,
                maxHeight: menuPosition?.maxHeight ?? 'calc(100vh - 16px)',
                visibility: menuPosition ? 'visible' : 'hidden',
              }}
            >
              {children(() => setOpen(false))}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

/** Full-width hairline between menu sections, like the reference row menu. */
export function MenuSeparator({ compact = false }: { compact?: boolean }) {
  return (
    <div role="separator" className={cn('-mx-1 h-px bg-line', compact ? 'my-[3px]' : 'my-1')} />
  );
}

export function MenuItem({
  icon,
  tone,
  disabled,
  onClick,
  children,
}: {
  icon: string;
  tone?: 'danger';
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
      className={cn(
        'flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] transition-colors disabled:cursor-not-allowed disabled:opacity-50',
        tone === 'danger'
          ? 'text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-500/10'
          : 'text-ink-2 hover:bg-surface-2 hover:text-ink',
      )}
    >
      <svg
        className="h-3.5 w-3.5 shrink-0"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        aria-hidden
      >
        <path strokeLinecap="round" strokeLinejoin="round" d={icon} />
      </svg>
      {children}
    </button>
  );
}

function formatInterval(seconds: number): string {
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

/** Compact state duration in the reference's unit style: `1mo 2d 9h 29m`. */
function formatStateDuration(seconds: number): string {
  const totalSeconds = Math.max(0, Math.floor(seconds));
  if (totalSeconds < 60) return `${totalSeconds}s`;

  const months = Math.floor(totalSeconds / 2_592_000);
  const days = Math.floor((totalSeconds % 2_592_000) / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);

  const parts: string[] = [];
  if (months > 0) parts.push(`${months}mo`);
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  parts.push(`${minutes}m`);
  return parts.join(' ');
}

export function MonitorStatusIcon({ status }: { status: AdminMonitor['status'] }) {
  return (
    <span className="ui-monitor-status" data-status={status} aria-hidden="true">
      <span className="ui-monitor-status-core" />
    </span>
  );
}

/** Reference-style checkbox: square, accent-filled when checked, dash when indeterminate. */
export function SelectionCheckbox({
  checked,
  indeterminate,
  disabled,
  label,
  onToggle,
}: {
  checked: boolean;
  indeterminate: boolean;
  disabled?: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={indeterminate ? 'mixed' : checked}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        onToggle();
      }}
      className="ui-selection-checkbox"
      data-state={indeterminate ? 'mixed' : checked ? 'checked' : 'unchecked'}
    >
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={2.2} aria-hidden>
        {indeterminate ? (
          <path strokeLinecap="round" d="M4.5 8h7" />
        ) : (
          <path strokeLinecap="round" strokeLinejoin="round" d="M3.6 8.3 6.5 11.2l5.9-6.4" />
        )}
      </svg>
    </button>
  );
}

export function MonitorList({
  monitors,
  metricsById: _metricsById,
  incidentsByMonitorId,
  groupMode,
  groupLabelOf,
  groupLabelText,
  groupCounts,
  selectedIds,
  bulkBusy,
  ratingLevel: _ratingLevel,
  testingMonitorId,
  selectionMode,
  onToggleSelect,
  onCreateInGroup,
  onRenameGroup,
  onRemoveGroup,
  onCreateGroup,
  onEnterSelectionMode,
  onCancelSelectionMode,
  sortControl,
  onReorderGroup,
  onOpen,
  onTest,
  pluginMonitorActions = [],
  onRunPluginAction,
  onConfigurePluginAction,
  onTogglePause,
  onEdit,
  onDelete,
  onViewIncidents,
  onDuplicate,
  onSendTestAlert,
  onDuplicatePending,
  footer,
}: MonitorListProps) {
  const { t, locale } = useI18n();
  const [collapsedGroups, setCollapsedGroups] = useState<string[]>([]);
  const [allMonitorsCollapsed, setAllMonitorsCollapsed] = useState(false);
  const [draggingGroup, setDraggingGroup] = useState<string | null>(null);
  const [dragOverGroup, setDragOverGroup] = useState<string | null>(null);

  const groupMembers = useMemo(() => {
    const map = new Map<string, AdminMonitor[]>();
    for (const monitor of monitors) {
      const label = groupLabelOf(monitor);
      const bucket = map.get(label);
      if (bucket) bucket.push(monitor);
      else map.set(label, [monitor]);
    }
    return map;
  }, [monitors, groupLabelOf]);

  const toggleGroupSelection = (label: string, groupMembersOverride?: AdminMonitor[]) => {
    const members = groupMembersOverride ?? groupMembers.get(label) ?? [];
    const allSelectedNow =
      members.length > 0 && members.every((monitor) => selectedIds.has(monitor.id));
    for (const monitor of members) {
      const isSelected = selectedIds.has(monitor.id);
      if (allSelectedNow ? isSelected : !isSelected) onToggleSelect(monitor.id);
    }
  };

  const toggleGroup = (label: string) => {
    setCollapsedGroups((previous) =>
      previous.includes(label) ? previous.filter((item) => item !== label) : [...previous, label],
    );
  };

  const renderGroupHeader = (groupLabel: string, members: AdminMonitor[], synthetic = false) => {
    const groupSize = synthetic ? members.length : (groupCounts.get(groupLabel) ?? members.length);
    const groupAllSelected =
      members.length > 0 && members.every((item) => selectedIds.has(item.id));
    const collapsed = synthetic ? allMonitorsCollapsed : collapsedGroups.includes(groupLabel);

    return (
      <div className="ui-group-head group/ghead flex w-full items-center justify-between">
        {selectionMode ? (
          <SelectionCheckbox
            checked={groupAllSelected}
            indeterminate={!groupAllSelected && members.some((item) => selectedIds.has(item.id))}
            disabled={bulkBusy || groupSize === 0}
            label={t('admin_dashboard.monitor_select_visible')}
            onToggle={() => toggleGroupSelection(groupLabel, members)}
          />
        ) : null}
        {!synthetic && !selectionMode && onReorderGroup ? (
          <button
            type="button"
            draggable={Boolean(onReorderGroup) && groupMembers.size > 1}
            aria-label={t('admin_dashboard.group_drag', { group: groupLabelText(groupLabel) })}
            title={t('admin_dashboard.group_drag', { group: groupLabelText(groupLabel) })}
            onClick={(event) => event.preventDefault()}
            onDragStart={(event) => {
              event.stopPropagation();
              event.dataTransfer.setData(MONITOR_GROUP_DRAG_TYPE, groupLabel);
              event.dataTransfer.setData('text/plain', groupLabel);
              event.dataTransfer.effectAllowed = 'move';
              setDraggingGroup(groupLabel);
              setDragOverGroup(null);
            }}
            onDragEnd={() => {
              setDraggingGroup(null);
              setDragOverGroup(null);
            }}
            className="ui-monitor-grip cursor-grab active:cursor-grabbing"
          >
            <svg viewBox="0 0 16 16" fill="currentColor">
              <circle cx="6" cy="4" r="1.1" />
              <circle cx="10" cy="4" r="1.1" />
              <circle cx="6" cy="8" r="1.1" />
              <circle cx="10" cy="8" r="1.1" />
              <circle cx="6" cy="12" r="1.1" />
              <circle cx="10" cy="12" r="1.1" />
            </svg>
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => {
            if (synthetic) setAllMonitorsCollapsed((previous) => !previous);
            else toggleGroup(groupLabel);
          }}
          aria-expanded={!collapsed}
          className="ui-group-head-toggle flex min-w-0 flex-1 items-center text-left"
        >
          <svg
            className="ui-chevron ui-group-head-chevron"
            data-open={!collapsed}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={2.6}
            aria-hidden
          >
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 6l6 6-6 6" />
          </svg>
          <span className="ui-group-head-name truncate">
            {synthetic ? t('admin_dashboard.tab_all_monitors') : groupLabelText(groupLabel)}
          </span>
        </button>
        <div className="ui-group-head-actions">
          {sortControl}
          {!synthetic && onCreateInGroup ? (
            <button
              type="button"
              aria-label={t('admin_dashboard.create_monitor')}
              title={t('admin_dashboard.create_monitor')}
              onClick={() => onCreateInGroup(groupLabel)}
              className="ui-icon-btn"
            >
              <svg
                className="h-4 w-4"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.8}
                aria-hidden
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
              </svg>
            </button>
          ) : null}
          <RowMenu label={t('admin_dashboard.monitor_actions')}>
            {(close) => (
              <>
                {!synthetic ? (
                  <>
                    <MenuItem
                      icon="M12 4.5v15m7.5-7.5h-15"
                      onClick={() => {
                        close();
                        onCreateInGroup?.(groupLabel);
                      }}
                    >
                      {t('admin_dashboard.create_monitor')}
                    </MenuItem>
                    <MenuSeparator compact />
                  </>
                ) : null}
                <MenuItem
                  icon={
                    selectionMode
                      ? 'M6 6l12 12M18 6 6 18'
                      : 'M9 12.75 11.25 15 15 9.75M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z'
                  }
                  onClick={() => {
                    close();
                    if (selectionMode) onCancelSelectionMode?.();
                    else onEnterSelectionMode?.();
                  }}
                >
                  {selectionMode
                    ? t('admin_dashboard.monitor_cancel_selection')
                    : t('admin_dashboard.monitor_enter_selection')}
                </MenuItem>
                <MenuItem
                  icon="M4.5 12.75l6 6 9-13.5"
                  disabled={bulkBusy || groupSize === 0}
                  onClick={() => {
                    close();
                    if (!selectionMode) onEnterSelectionMode?.();
                    toggleGroupSelection(groupLabel, members);
                  }}
                >
                  {t('admin_dashboard.monitor_select_all')}
                </MenuItem>
                <MenuItem
                  icon="m16.862 4.487 1.687-1.688a1.875 1.875 0 1 1 2.652 2.652L10.582 16.07a4.5 4.5 0 0 1-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 0 1 1.13-1.897l8.932-8.931Zm0 0L19.5 7.125"
                  disabled={
                    synthetic || selectionMode || !onRenameGroup || isDefaultGroup(groupLabel)
                  }
                  onClick={() => {
                    close();
                    onRenameGroup?.(groupLabel);
                  }}
                >
                  {t('common.rename')}
                </MenuItem>
                <MenuSeparator compact />
                <MenuItem
                  icon="m14.74 9-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 0 1-2.244 2.077H8.084a2.25 2.25 0 0 1-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 0 0-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 0 1 3.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 0 0-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 0 0-7.5 0"
                  tone="danger"
                  disabled={synthetic || !onRemoveGroup || isDefaultGroup(groupLabel)}
                  onClick={() => {
                    close();
                    onRemoveGroup?.(groupLabel);
                  }}
                >
                  {t('common.remove')}
                </MenuItem>
              </>
            )}
          </RowMenu>
        </div>
      </div>
    );
  };

  const renderMonitorRow = (monitor: AdminMonitor) => {
    const selected = selectedIds.has(monitor.id);
    const testing = testingMonitorId === monitor.id;
    const duplicating = onDuplicatePending?.(monitor) ?? false;
    const incident = incidentsByMonitorId?.get(monitor.id);
    const statusDuration =
      monitor.last_status_change_at && monitor.last_status_change_at > 0
        ? formatStateDuration(Date.now() / 1000 - monitor.last_status_change_at)
        : null;
    const isHeartbeat = monitor.type === 'heartbeat';
    const rowTarget =
      monitor.name.trim() ||
      (isHeartbeat
        ? monitor.name
        : (monitor.display_url ?? monitor.target).replace(/^https?:\/\//, ''));

    return (
      <div key={monitor.id} className="ui-monitor-row" data-selected={selected}>
        <div
          className="flex min-h-[57px] cursor-pointer items-center justify-between gap-4 px-5"
          onClick={() => {
            if (selectionMode) onToggleSelect(monitor.id);
            else onOpen(monitor);
          }}
        >
          <div className="flex min-w-0 flex-1 items-center gap-4">
            <label
              className={cn(
                'grid h-10 w-10 shrink-0 place-items-center',
                selectionMode && 'cursor-pointer',
              )}
              onClick={(event) => event.stopPropagation()}
            >
              {selectionMode ? (
                <SelectionCheckbox
                  checked={selected}
                  indeterminate={false}
                  disabled={bulkBusy}
                  label={t('admin_dashboard.monitor_select_row', { name: monitor.name })}
                  onToggle={() => onToggleSelect(monitor.id)}
                />
              ) : (
                <span className="pointer-events-none grid h-full w-full place-items-center">
                  <MonitorStatusIcon status={monitor.status} />
                </span>
              )}
            </label>

            <div className="min-w-0">
              <div
                className="ui-monitor-name truncate"
                title={
                  isHeartbeat
                    ? monitor.name
                    : monitor.name + ' · ' + (monitor.display_url ?? monitor.target)
                }
              >
                {rowTarget}
              </div>
              <div className="ui-monitor-meta mt-1 flex min-w-0 items-center">
                <span className={cn('shrink-0', 'ui-monitor-state-' + monitor.status)}>
                  {statusLabel(monitor.status, t)}
                </span>
                {statusDuration ? (
                  <span className="ui-monitor-meta-time shrink-0 truncate">{statusDuration}</span>
                ) : null}
                {monitor.show_on_status_page ? (
                  <a
                    href="/"
                    className="ui-monitor-status-page-link ui-monitor-status-page-inline truncate"
                    onClick={(event) => event.stopPropagation()}
                  >
                    {t('admin_dashboard.monitor_used_on_status_page')}
                  </a>
                ) : null}
              </div>
            </div>
          </div>

          <div className="ui-monitor-row-actions">
            {monitor.show_on_status_page ? (
              <a
                href="/"
                className="ui-monitor-status-page-pill"
                onClick={(event) => event.stopPropagation()}
              >
                <svg
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  aria-hidden
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M3.5 2.5h6l3 3v8a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z"
                  />
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9.5 2.5v3h3" />
                </svg>
                {t('admin_dashboard.monitor_used_on_status_page')}
              </a>
            ) : null}
            {incident ? (
              <Link
                to={adminIncidentDetailPath(incident.id)}
                className="ui-monitor-incident-pill"
                aria-label={t('admin_dashboard.monitor_incident_open')}
                title={t('admin_dashboard.monitor_incident_open')}
                onClick={(event) => event.stopPropagation()}
              >
                <span className="ui-monitor-incident-icon">
                  <svg
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={1.4}
                    aria-hidden
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="M8 1.8 2.9 3.9v4.3c0 3 2.2 5.3 5.1 6 2.9-.7 5.1-3 5.1-6V3.9L8 1.8Z"
                    />
                    <path strokeLinecap="round" d="M8 6v2.4" />
                    <path strokeLinecap="round" d="M8 10.4h.01" />
                  </svg>
                </span>
                <span className="ui-monitor-incident-pill-label">
                  {t('admin_dashboard.monitor_incident_open')}
                </span>
                <span className="ui-monitor-incident-caret" aria-hidden>
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.8}>
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      d="m6.5 4.5 3.5 3.5-3.5 3.5"
                    />
                  </svg>
                </span>
              </Link>
            ) : null}
            {monitor.status === 'paused' ? (
              <span className="ui-monitor-paused-badge">
                <svg
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={1.7}
                  aria-hidden
                >
                  <path strokeLinecap="round" d="M6 4.5v7M10 4.5v7" />
                </svg>
                {statusLabel('paused', t)}
              </span>
            ) : null}
            <span className="ui-monitor-row-schedule" title={t('monitor_form.interval_sec')}>
              <svg className="ui-monitor-schedule-icon" viewBox="0 0 16 16" fill="none" aria-hidden>
                <circle cx="8" cy="8" r="1.6" fill="currentColor" fillOpacity={1} />
                <circle cx="8" cy="8" r="7.5" stroke="currentColor" strokeOpacity={0.45} />
                <circle cx="8" cy="8" r="4.3" stroke="currentColor" strokeOpacity={0.75} />
              </svg>
              {formatInterval(monitor.interval_sec)}
            </span>

            <RowMenu hidden={selectionMode} label={t('admin_dashboard.monitor_actions')}>
              {(close) => (
                <>
                  <MenuItem
                    icon="M12 3l7 3v5.5c0 4.2-2.9 7.7-7 8.9-4.1-1.2-7-4.7-7-8.9V6l7-3Zm0 5.2v3.2m0 2.6h.01"
                    onClick={() => {
                      close();
                      onViewIncidents(monitor);
                    }}
                  >
                    {t('admin_dashboard.monitor_view_incidents')}
                  </MenuItem>
                  <MenuItem
                    icon="M10.343 3.94c.09-.542.56-.94 1.11-.94h1.093c.55 0 1.02.398 1.11.94l.149.894c.07.424.384.764.78.93.398.164.855.142 1.205-.108l.737-.527a1.125 1.125 0 0 1 1.45.12l.773.774c.39.389.44 1.002.12 1.45l-.527.737c-.25.35-.272.806-.107 1.204.165.397.505.71.93.78l.893.15c.543.09.94.56.94 1.109v1.094c0 .55-.397 1.02-.94 1.11l-.893.149c-.425.07-.765.383-.93.78-.165.398-.143.854.107 1.204l.527.738c.32.447.269 1.06-.12 1.45l-.774.773a1.125 1.125 0 0 1-1.449.12l-.738-.527c-.35-.25-.806-.272-1.203-.107-.397.165-.71.505-.781.929l-.149.894c-.09.542-.56.94-1.11.94h-1.094c-.55 0-1.019-.398-1.11-.94l-.148-.894c-.071-.424-.384-.764-.781-.93-.398-.164-.854-.142-1.204.108l-.738.527c-.447.32-1.06.269-1.45-.12l-.773-.774a1.125 1.125 0 0 1-.12-1.45l.527-.737c.25-.35.273-.806.108-1.204-.165-.398-.505-.71-.93-.78l-.894-.15c-.542-.09-.94-.56-.94-1.109v-1.094c0-.55.398-1.02.94-1.11l.894-.149c.424-.07.765-.383.93-.78.165-.398.143-.854-.107-1.204l-.527-.738a1.125 1.125 0 0 1 .12-1.45l.773-.773a1.125 1.125 0 0 1 1.45-.12l.737.527c.35.25.807.272 1.204.107.397-.165.71-.505.78-.929l.15-.894Z"
                    onClick={() => {
                      close();
                      onEdit(monitor);
                    }}
                  >
                    {t('admin_dashboard.monitor_configure')}
                  </MenuItem>
                  <MenuItem
                    icon={
                      monitor.status === 'paused'
                        ? 'M5.25 5.653c0-.856.917-1.398 1.667-.986l11.54 6.347a1.125 1.125 0 0 1 0 1.972l-11.54 6.347a1.125 1.125 0 0 1-1.667-.986V5.653Z'
                        : 'M15.75 5.25v13.5m-7.5-13.5v13.5'
                    }
                    onClick={() => {
                      close();
                      onTogglePause(monitor);
                    }}
                  >
                    {monitor.status === 'paused'
                      ? t('admin_dashboard.monitor_unpause')
                      : t('common.pause')}
                  </MenuItem>
                  <MenuItem
                    icon="M8 7V5.25A1.25 1.25 0 0 1 9.25 4h5.5A1.25 1.25 0 0 1 16 5.25V7m-8 0h8m-8 0H5.5A1.5 1.5 0 0 0 4 8.5v9A1.5 1.5 0 0 0 5.5 19h13a1.5 1.5 0 0 0 1.5-1.5v-9A1.5 1.5 0 0 0 18.5 7H16"
                    disabled={duplicating}
                    onClick={() => {
                      close();
                      onDuplicate(monitor);
                    }}
                  >
                    {duplicating
                      ? t('admin_dashboard.monitor_duplicating')
                      : t('admin_dashboard.monitor_duplicate')}
                  </MenuItem>
                  <MenuItem
                    icon="m3.75 13.5 10.5-11.25L12 10.5h8.25L9.75 21.75 12 13.5H3.75Z"
                    disabled={testing}
                    onClick={() => {
                      close();
                      onTest(monitor);
                    }}
                  >
                    {testing ? t('common.testing') : t('admin_dashboard.monitor_run_check')}
                  </MenuItem>
                  <MenuItem
                    icon="M6 12 3.269 3.125A59.769 59.769 0 0 1 21.485 12 59.768 59.768 0 0 1 3.27 20.875L5.999 12Zm0 0h7.5"
                    disabled={monitor.type === 'heartbeat'}
                    onClick={() => {
                      close();
                      onSendTestAlert(monitor);
                    }}
                  >
                    {t('admin_dashboard.monitor_send_test_alert')}
                  </MenuItem>
                  {pluginMonitorActions.length > 0 ? (
                    <>
                      <MenuSeparator />
                      {pluginMonitorActions.map((action) => (
                        <MenuItem
                          key={`${action.plugin_id}:${action.key}`}
                          icon="M9 3v4m6-4v4M6 7h12v4a6 6 0 0 1-12 0V7zm6 10v4"
                          onClick={() => {
                            close();
                            if (action.form || action.panel) {
                              onConfigurePluginAction?.(action, monitor);
                              return;
                            }
                            if (action.confirm && !window.confirm(action.confirm)) {
                              return;
                            }
                            onRunPluginAction?.(action.plugin_id, action.key, monitor);
                          }}
                        >
                          {action.plugin_locales?.[locale]?.actions?.[action.key]?.label ??
                            action.label}
                        </MenuItem>
                      ))}
                    </>
                  ) : null}
                  <MenuSeparator />
                  <MenuItem
                    icon="m9 12.75 3 3m0 0 3-3m-3 3v-7.5M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z"
                    onClick={() => {
                      close();
                      onEnterSelectionMode?.();
                      onToggleSelect(monitor.id);
                    }}
                  >
                    {t('admin_dashboard.monitor_select')}
                  </MenuItem>
                  <MenuItem
                    icon="M2.25 12.75V12A2.25 2.25 0 0 1 4.5 9.75h15A2.25 2.25 0 0 1 21.75 12v.75m-8.69-6.44-2.12-2.12a1.5 1.5 0 0 0-1.061-.44H4.5A2.25 2.25 0 0 0 2.25 6v12a2.25 2.25 0 0 0 2.25 2.25h15A2.25 2.25 0 0 0 21.75 18V9a2.25 2.25 0 0 0-2.25-2.25h-5.379a1.5 1.5 0 0 1-1.06-.44Z"
                    onClick={() => {
                      close();
                      onCreateGroup?.(monitor);
                    }}
                  >
                    {t('admin_dashboard.monitor_create_group')}
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem
                    icon="m14.74 9-.346 9m-4.788 0L9.26 9m9.968-3.21c.342.052.682.107 1.022.166m-1.022-.165L18.16 19.673a2.25 2.25 0 0 1-2.244 2.077H8.084a2.25 2.25 0 0 1-2.244-2.077L4.772 5.79m14.456 0a48.108 48.108 0 0 0-3.478-.397m-12 .562c.34-.059.68-.114 1.022-.165m0 0a48.11 48.11 0 0 1 3.478-.397m7.5 0v-.916c0-1.18-.91-2.164-2.09-2.201a51.964 51.964 0 0 0-3.32 0c-1.18.037-2.09 1.022-2.09 2.201v.916m7.5 0a48.667 48.667 0 0 0-7.5 0"
                    tone="danger"
                    onClick={() => {
                      close();
                      onDelete(monitor);
                    }}
                  >
                    {t('common.delete')}
                  </MenuItem>
                </>
              )}
            </RowMenu>
          </div>
        </div>
      </div>
    );
  };

  const groupEntries = [...groupMembers.entries()];

  return (
    <>
      {groupMode === 'grouped' ? (
        <>
          <div className="ui-monitor-groups">
            {groupEntries.map(([groupLabel, members]) => (
              <section
                key={groupLabel}
                className="ui-monitor-list"
                data-drag-over={dragOverGroup === groupLabel}
                onDragOver={(event) => {
                  const types = Array.from(event.dataTransfer.types);
                  const hasGroupPayload =
                    types.includes(MONITOR_GROUP_DRAG_TYPE) ||
                    (draggingGroup !== null && types.includes('text/plain'));
                  if (!onReorderGroup || !hasGroupPayload || draggingGroup === groupLabel) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  setDragOverGroup(groupLabel);
                }}
                onDragLeave={(event) => {
                  const nextTarget = event.relatedTarget;
                  if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget))
                    return;
                  setDragOverGroup((current) => (current === groupLabel ? null : current));
                }}
                onDrop={(event) => {
                  if (!onReorderGroup) return;
                  const source =
                    event.dataTransfer.getData(MONITOR_GROUP_DRAG_TYPE) ||
                    (draggingGroup ? event.dataTransfer.getData('text/plain') : '');
                  if (!source) return;
                  event.preventDefault();
                  event.stopPropagation();
                  setDraggingGroup(null);
                  setDragOverGroup(null);
                  if (source !== groupLabel) onReorderGroup(source, groupLabel);
                }}
              >
                {renderGroupHeader(groupLabel, members)}
                {!collapsedGroups.includes(groupLabel) ? members.map(renderMonitorRow) : null}
              </section>
            ))}
          </div>
          {selectionMode ? <div className="ui-monitor-list-footer">{footer}</div> : null}
        </>
      ) : (
        <>
          <section className="ui-monitor-list">
            {renderGroupHeader('', monitors, true)}
            {!allMonitorsCollapsed ? monitors.map(renderMonitorRow) : null}
          </section>
          {selectionMode ? <div className="ui-monitor-list-footer">{footer}</div> : null}
        </>
      )}
    </>
  );
}
