import React, { useState, useEffect } from 'react';
import { getLastEditedForKeys, subscribeLastEdited } from '../utils/storage';

const TAB_STORAGE_KEYS = {
  dashboard: null,
  'branch-performance': ['leads_branchPerformance_v1', 'leads_branchPerformanceConfig_v1'],
  'sydney-sales': ['leads_sydneySalesSummary_v1', 'leads_sydneySalesConfig_v1'],
  'profit-loss': ['profit_loss_main_list'],
  'monthly-revenue': ['staff_productivity_reports_main_list'],
  sites: ['sites_main_list'],
  'task-matrix': ['periodical_tasks_main_list'],
  'lead-manager': [
    'leads_payscleep_lead_reports_v2',
    'leads_payscleep_lead_counselors_v3',
    'leads_user_all',
    'leads_user_*',
  ],
  users: ['profiles_all'],
};

const KEY_LABELS = {
  leads_branchPerformance_v1: 'Branch Performance',
  leads_branchPerformanceConfig_v1: 'Branch Performance',
  leads_sydneySalesSummary_v1: 'Sydney Sales',
  leads_sydneySalesConfig_v1: 'Sydney Sales',
  profit_loss_main_list: 'Profit & Loss',
  staff_productivity_reports_main_list: 'Staff Productivity',
  sites_main_list: 'Sites',
  periodical_tasks_main_list: 'Task Matrix',
  leads_payscleep_lead_reports_v2: 'Lead Manager',
  leads_payscleep_lead_counselors_v3: 'Lead Manager',
  leads_user_all: 'Lead Manager',
  profiles_all: 'User Management',
};

const getKeyLabel = (key) => {
  if (!key) return null;
  if (KEY_LABELS[key]) return KEY_LABELS[key];
  if (key.startsWith('leads_user_')) return 'Lead Manager';
  return null;
};

const formatRelativeTime = (isoString) => {
  if (!isoString) return '';
  const ts = new Date(isoString).getTime();
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  const diffMonth = Math.floor(diffDay / 30);
  return `${diffMonth}mo ago`;
};

const formatExactTime = (isoString) => {
  if (!isoString) return '';
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
};

export default function LastEditedBanner({ activeTab, syncVersion = 0 }) {
  const keys = Object.prototype.hasOwnProperty.call(TAB_STORAGE_KEYS, activeTab)
    ? TAB_STORAGE_KEYS[activeTab]
    : null;

  const [info, setInfo] = useState(() => getLastEditedForKeys(keys));
  const [, setTick] = useState(0);

  useEffect(() => {
    setInfo(getLastEditedForKeys(keys));
    const unsubscribe = subscribeLastEdited(() => {
      setInfo(getLastEditedForKeys(keys));
    });
    return unsubscribe;
  }, [activeTab, syncVersion]);

  useEffect(() => {
    const timer = setInterval(() => setTick((t) => t + 1), 60000);
    return () => clearInterval(timer);
  }, []);

  if (!info || !info.updatedAt) {
    return (
      <div className="mb-4 px-3.5 py-2 bg-white border border-zinc-200/80 rounded-lg flex items-center gap-2 text-xs text-zinc-500 print:hidden">
        <svg className="w-3.5 h-3.5 text-zinc-400 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
        <span>Last edited: No cloud edit history yet</span>
      </div>
    );
  }

  const sectionLabel = activeTab === 'dashboard' ? getKeyLabel(info.key) : null;
  const relative = formatRelativeTime(info.updatedAt);
  const exact = formatExactTime(info.updatedAt);

  return (
    <div className="mb-4 px-3.5 py-2 bg-white border border-zinc-200/80 rounded-lg flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-600 print:hidden">
      <div className="flex items-center gap-2 min-w-0">
        <svg className="w-3.5 h-3.5 text-zinc-400 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
        <span className="truncate">
          Last edited by{' '}
          <strong className="text-zinc-900 font-semibold">
            {info.updatedBy || 'Unknown (will record on next edit)'}
          </strong>
          {sectionLabel && (
            <>
              {' '}in <span className="font-medium text-zinc-800">{sectionLabel}</span>
            </>
          )}
        </span>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <span className="text-zinc-500">{exact}</span>
        {relative && (
          <span className="px-2 py-0.5 rounded-full bg-zinc-100 text-zinc-700 font-medium border border-zinc-200/70">
            {relative}
          </span>
        )}
      </div>
    </div>
  );
}
