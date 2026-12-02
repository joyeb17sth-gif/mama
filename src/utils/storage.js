import { supabase } from './supabaseClient';
import { encryptData, decryptData } from './encryptionUtils';
import localforage from 'localforage';

localforage.config({
  name: 'SitalPayslip',
  storeName: 'app_data'
});

export const memoryCache = {
  contractors: [],
  sites: [],
  siteAllocations: [],
  periodicalTasks: [],
  profitLoss: null,
  profiles: null,
  leads: [],
  payscleep_lead_reports_v2: [],
  payscleep_lead_counselors_v3: [],
  staffProductivityReports: [],
  branchPerformance: [],
  sydneySalesSummary: [],
  branchPerformanceConfig: null,
  sydneySalesConfig: null
};

export const syncMetadata = {};
export const lastEditedMetadata = {};
const lastEditedListeners = new Set();

export const subscribeLastEdited = (listener) => {
  lastEditedListeners.add(listener);
  return () => lastEditedListeners.delete(listener);
};

const recordLastEdited = (cacheKey, updatedAt, updatedBy = null) => {
  if (!cacheKey || !updatedAt) return;
  const prev = lastEditedMetadata[cacheKey];
  const resolvedBy = updatedBy || prev?.updatedBy || null;
  if (prev?.updatedAt === updatedAt && prev?.updatedBy === resolvedBy) {
    return;
  }
  lastEditedMetadata[cacheKey] = { updatedAt, updatedBy: resolvedBy };
  localforage.setItem('last_edited_metadata', lastEditedMetadata).catch(() => {});
  lastEditedListeners.forEach((listener) => {
    try {
      listener();
    } catch (e) {}
  });
};

export const getLastEditedForKeys = (keys = null) => {
  const allKeys = Object.keys(lastEditedMetadata);
  let targetKeys;
  if (Array.isArray(keys) && keys.length > 0) {
    const matched = new Set();
    keys.forEach((key) => {
      if (typeof key === 'string' && key.endsWith('*')) {
        const prefix = key.slice(0, -1);
        allKeys.forEach((k) => {
          if (k.startsWith(prefix)) matched.add(k);
        });
      } else {
        matched.add(key);
      }
    });
    targetKeys = Array.from(matched);
  } else {
    targetKeys = allKeys;
  }

  let best = null;
  let bestTime = -1;
  targetKeys.forEach((key) => {
    const entry = lastEditedMetadata[key];
    if (!entry?.updatedAt) return;
    const t = new Date(entry.updatedAt).getTime();
    if (!Number.isNaN(t) && t > bestTime) {
      bestTime = t;
      best = { key, updatedAt: entry.updatedAt, updatedBy: entry.updatedBy || null };
    }
  });
  return best;
};

// Error callback for save failures — App.jsx hooks into this to show toast
let _onSaveError = null;
export const setOnSaveError = (callback) => { _onSaveError = callback; };

// Initialize the storage on app start
export const initStorage = async () => {
  try {
    const [storedMetadata, storedLastEdited] = await Promise.all([
      localforage.getItem('sync_metadata'),
      localforage.getItem('last_edited_metadata')
    ]);
    if (storedMetadata) {
      Object.assign(syncMetadata, storedMetadata);
    }
    if (storedLastEdited) {
      Object.assign(lastEditedMetadata, storedLastEdited);
    }
  } catch (e) {
    if (import.meta.env.DEV) console.error("Error loading sync metadata:", e);
  }

  const keys = Object.keys(memoryCache);

  // Load all keys from IndexedDB in PARALLEL instead of sequentially
  const results = await Promise.all(
    keys.map(async (key) => {
      let stored = await localforage.getItem(key);

      // Migration from old localStorage
      if (!stored) {
        const legacyStored = localStorage.getItem(key);
        if (legacyStored) {
          await localforage.setItem(key, legacyStored);
          stored = legacyStored;
          // Clean up small local storage but keeping it clean
          localStorage.removeItem(key);
        }
      }
      return { key, stored };
    })
  );

  // Apply results to memoryCache (synchronous, fast)
  for (const { key, stored } of results) {
    if (stored) {
      const decrypted = decryptData(stored);
      // For some keys it might be null, default to empty array
      memoryCache[key] = (decrypted || []).filter ? (decrypted || []).filter(Boolean) : (decrypted || []);
    } else {
      memoryCache[key] = [];
    }
  }
};


// Helper to save data to Supabase
const saveToCloud = async (table, id, data, consultantId = null) => {
  const encrypted = encryptData(data);
  const now = new Date().toISOString();
  let editorEmail = null;
  try {
    const { data: { session } } = await supabase.auth.getSession();
    editorEmail = session?.user?.email || null;
  } catch (e) {}

  const payload = { id, data: encrypted, updated_at: now };
  if (editorEmail) {
    payload.updated_by = editorEmail;
  }
  if (consultantId) {
    payload.consultant_id = consultantId;
  }
  
  const { data: responseData, error } = await supabase
    .from(table)
    .upsert(payload)
    .select('updated_at, updated_by')
    .single();

  if (error) {
    console.error(`Cloud sync failed for ${table}:`, error);
    if (_onSaveError) _onSaveError(`Failed to sync data to cloud. Changes saved locally.`);
    return false;
  }

  if (responseData && responseData.updated_at) {
    const cacheKey = `${table}_${id}`;
    syncMetadata[cacheKey] = responseData.updated_at;
    await localforage.setItem('sync_metadata', syncMetadata);
    recordLastEdited(cacheKey, responseData.updated_at, responseData.updated_by || editorEmail);
  }
  return true;
};

// Helper to get all data from a Supabase table
const getFromCloud = async (table) => {
  const { data, error } = await supabase
    .from(table)
    .select('data');

  if (error) {
    if (import.meta.env.DEV) console.error(`Error fetching from ${table}:`, error);
    return [];
  }

  return data.map(item => decryptData(item.data)).filter(Boolean);
};

// Helper for single record tables (like credentials or global settings)
const getSingleFromCloud = async (table, id) => {
  try {
    const cacheKey = `${table}_${id}`;

    // 1. Fetch only the updated_at / updated_by metadata to see if cloud has newer data
    const { data: cloudRow, error: timeError } = await supabase
      .from(table)
      .select('updated_at, updated_by')
      .eq('id', id)
      .maybeSingle();

    if (!timeError && !cloudRow) {
      return null;
    }

    if (timeError) {
      // Fall back to normal fetch if metadata read errored
      const { data, error } = await supabase
        .from(table)
        .select('data, updated_at, updated_by')
        .eq('id', id)
        .maybeSingle();

      if (error || !data) return null;

      const decrypted = decryptData(data.data);
      if (data.updated_at) {
        syncMetadata[cacheKey] = data.updated_at;
        await localforage.setItem('sync_metadata', syncMetadata);
        recordLastEdited(cacheKey, data.updated_at, data.updated_by);
      }
      return decrypted;
    }

    const cloudTimestamp = cloudRow.updated_at;
    if (cloudTimestamp) {
      recordLastEdited(cacheKey, cloudTimestamp, cloudRow.updated_by);
    }

    const localTimestamp = syncMetadata[cacheKey];

    // If local version matches cloud timestamp exactly, skip download and return undefined to signal "no change"
    if (localTimestamp && cloudTimestamp) {
      const localTime = new Date(localTimestamp).getTime();
      const cloudTime = new Date(cloudTimestamp).getTime();
      if (localTime === cloudTime) {
        return undefined;
      }
    }

    // 2. Otherwise (no timestamp or different), fetch the actual data blob
    const { data, error } = await supabase
      .from(table)
      .select('data, updated_at, updated_by')
      .eq('id', id)
      .maybeSingle();

    if (error || !data) return null;

    if (data.updated_at) {
      syncMetadata[cacheKey] = data.updated_at;
      await localforage.setItem('sync_metadata', syncMetadata);
      recordLastEdited(cacheKey, data.updated_at, data.updated_by);
    }
    return decryptData(data.data);
  } catch (err) {
    if (import.meta.env.DEV) console.error(`Error in getSingleFromCloud for ${table}:`, err);
    return null;
  }
};

// --- CONTRACTORS ---
export const saveContractors = async (contractors) => {
  memoryCache.contractors = contractors;
  await localforage.setItem('contractors', encryptData(contractors));
  await saveToCloud('contractors', 'main_list', contractors);
};
export const getContractorsAsync = () => getSingleFromCloud('contractors', 'main_list');
export const getContractors = () => memoryCache.contractors;

// --- SITES ---
export const saveSites = async (sites) => {
  memoryCache.sites = sites;
  await localforage.setItem('sites', encryptData(sites));
  await saveToCloud('sites', 'main_list', sites);
};
export const getSitesAsync = () => getSingleFromCloud('sites', 'main_list');
export const getSites = () => memoryCache.sites;

// --- SITE ALLOCATIONS ---
export const getSiteAllocations = () => memoryCache.siteAllocations;

// --- STAFF PRODUCTIVITY REPORTS ---
export const saveStaffProductivityReports = async (reports) => {
  memoryCache.staffProductivityReports = reports;
  await localforage.setItem('staffProductivityReports', encryptData(reports));
  await saveToCloud('staff_productivity_reports', 'main_list', reports);
};
export const getStaffProductivityReportsAsync = () => getSingleFromCloud('staff_productivity_reports', 'main_list');
export const getStaffProductivityReports = () => memoryCache.staffProductivityReports;

// --- PERIODICAL TASKS ---
export const savePeriodicalTasks = async (tasks) => {
  memoryCache.periodicalTasks = tasks;
  await localforage.setItem('periodicalTasks', encryptData(tasks));
  await saveToCloud('periodical_tasks', 'main_list', tasks);
};
export const getPeriodicalTasksAsync = () => getSingleFromCloud('periodical_tasks', 'main_list');
export const getPeriodicalTasks = () => memoryCache.periodicalTasks;

// --- PROFIT & LOSS (Multi-Company) ---
// Data shape: { version: 2, profiles: [...], companies: { companyId: [...periods] } }
// Backward compat: if loaded data is an old-style array, it gets auto-migrated.

const DEFAULT_PL_PROFILES = [
  { id: 'seetal_management', name: 'Seetal Management', type: 'site_based', color: '#0075de', icon: 'building' },
  { id: 'search_education_australia', name: 'Search Education Australia', type: 'income_expense', color: '#7c3aed', icon: 'graduation' },
  { id: 'search_education_chile', name: 'Search Education Chile', type: 'income_expense', color: '#7c3aed', icon: 'graduation' },
  { id: 'search_education_nepal', name: 'Search Education Nepal', type: 'income_expense', color: '#7c3aed', icon: 'graduation' },
  { id: 'astra', name: 'Astra', type: 'astra', color: '#f59e0b', icon: 'building' },
  { id: 'medisafe', name: 'Medisafe', type: 'cogs_based', color: '#059669', icon: 'medical' },
];

export const migrateProfitLossData = (raw) => {
  // Already new format
  if (raw && raw.version === 2 && raw.profiles && raw.companies) {
    if (raw.companies.search_education && !raw.companies.search_education_australia) {
      raw.companies.search_education_australia = raw.companies.search_education;
      delete raw.companies.search_education;
    }
    raw.profiles = [...DEFAULT_PL_PROFILES];
    if (!raw.companies.search_education_australia) raw.companies.search_education_australia = [];
    if (!raw.companies.search_education_chile) raw.companies.search_education_chile = [];
    if (!raw.companies.search_education_nepal) raw.companies.search_education_nepal = [];
    if (!raw.companies.astra) raw.companies.astra = [];
    if (!raw.companies.medisafe) raw.companies.medisafe = [];
    return raw;
  }
  // Old format: an array of periods — migrate to Seetal Management
  if (Array.isArray(raw)) {
    return {
      version: 2,
      profiles: [...DEFAULT_PL_PROFILES],
      companies: {
        seetal_management: raw,
        search_education_australia: [],
        search_education_chile: [],
        search_education_nepal: [],
        astra: [],
        medisafe: [],
      },
    };
  }
  // Empty / null
  return {
    version: 2,
    profiles: [...DEFAULT_PL_PROFILES],
    companies: {
      seetal_management: [],
      search_education_australia: [],
      search_education_chile: [],
      search_education_nepal: [],
      astra: [],
      medisafe: [],
    },
  };
};

export const saveProfitLoss = async (data) => {
  const migrated = migrateProfitLossData(data);
  memoryCache.profitLoss = migrated;
  await localforage.setItem('profitLoss', encryptData(migrated));
  await saveToCloud('profit_loss', 'main_list', migrated);
};

// Concurrency-safe save for a single company inside Profit & Loss:
// fetches latest cloud blob first and merges only `companyId` so concurrent edits to other companies are never overwritten.
export const saveProfitLossCompany = async (companyId, updatedPeriods) => {
  const localCurrent = migrateProfitLossData(memoryCache.profitLoss);
  const optimistic = {
    ...localCurrent,
    companies: {
      ...localCurrent.companies,
      [companyId]: updatedPeriods,
    },
  };
  memoryCache.profitLoss = optimistic;
  await localforage.setItem('profitLoss', encryptData(optimistic));

  let base = optimistic;
  try {
    const { data: cloudRow, error } = await supabase
      .from('profit_loss')
      .select('data, updated_at, updated_by')
      .eq('id', 'main_list')
      .maybeSingle();

    if (!error && cloudRow?.data) {
      const decrypted = decryptData(cloudRow.data);
      if (decrypted) {
        base = migrateProfitLossData(decrypted);
      }
    }
  } catch (e) {
    if (import.meta.env.DEV) console.error('Error fetching latest profit_loss before merge:', e);
  }

  const merged = {
    ...base,
    companies: {
      ...base.companies,
      [companyId]: updatedPeriods,
    },
  };
  await saveProfitLoss(merged);
  return merged;
};

export const getProfitLossAsync = () => getSingleFromCloud('profit_loss', 'main_list');
export const getProfitLoss = () => {
  const raw = memoryCache.profitLoss;
  return migrateProfitLossData(raw);
};

// --- LEADS ---
export const saveLeads = async (leads) => {
  memoryCache.leads = leads;
  await localforage.setItem('leads', encryptData(leads));
  
  try {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) return;
    const userId = session.user.id;
    
    // Check if user is Admin or Leads Team
    const { data: profile } = await supabase.from('profiles').select('role').eq('id', userId).single();
    const isAdmin = profile?.role === 'admin' || profile?.role === 'leads_team';
    
    if (isAdmin) {
      // Group leads by consultantId (fallback to admin's ID if unassigned)
      const grouped = leads.reduce((acc, lead) => {
        const cid = lead.consultantId || userId;
        if (!acc[cid]) acc[cid] = [];
        acc[cid].push(lead);
        return acc;
      }, {});
      
      // Save every group. saveToCloud resolves false (it never throws) and surfaces its
      // own error on failure, so run the groups concurrently and let every group be
      // attempted even if one fails — no early-abort partial write (§4.6).
      const results = await Promise.all(
        Object.keys(grouped).map(cid => saveToCloud('leads', 'user_' + cid, grouped[cid], cid))
      );
      return results.every(Boolean);
    } else {
      // Consultant: force all leads to belong to them and save to their row
      const myLeads = leads.map(l => ({ ...l, consultantId: userId }));
      return await saveToCloud('leads', 'user_' + userId, myLeads, userId);
    }
  } catch (err) {
    if (import.meta.env.DEV) console.error("Error saving leads to cloud:", err);
    if (_onSaveError) _onSaveError('Failed to sync leads to cloud. Changes saved locally.');
  }
};

export const getLeadsAsync = async () => {
  try {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) return null;
    const userId = session.user.id;
    
    // Check if user is Admin or Leads Team
    const { data: profile } = await supabase.from('profiles').select('role').eq('id', userId).single();
    const isAdmin = profile?.role === 'admin' || profile?.role === 'leads_team';
    
    if (isAdmin) {
      // Fetch all genuine lead rows for Admin / Leads Team.
      // IMPORTANT: the `leads` table is a shared blob store — it ALSO holds non-lead
      // datasets under fixed ids (payscleep_lead_reports_v2, payscleep_lead_counselors_v3,
      // branchPerformance_v1, sydneySalesSummary_v1, *_config_v1). Genuine per-consultant
      // lead rows are always keyed 'user_<uuid>', so restrict the read to those; otherwise
      // those other arrays get flattened into the lead list and corrupt admin analytics (§4.1).
      const { data, error } = await supabase
        .from('leads')
        .select('data, consultant_id, updated_at, updated_by')
        .like('id', 'user_%');
      if (error) return null;
      
      let allLeads = [];
      let newestRow = null;
      let newestTime = -1;
      data.forEach(row => {
        if (row.updated_at) {
          const t = new Date(row.updated_at).getTime();
          if (!Number.isNaN(t) && t > newestTime) {
            newestTime = t;
            newestRow = row;
          }
        }
        const decrypted = decryptData(row.data);
        if (Array.isArray(decrypted)) {
          // Ensure consultantId is stamped on the objects if not already
          const tagged = decrypted.map(l => ({ ...l, consultantId: l.consultantId || row.consultant_id }));
          allLeads = [...allLeads, ...tagged];
        }
      });
      if (newestRow?.updated_at) {
        recordLastEdited('leads_user_all', newestRow.updated_at, newestRow.updated_by);
      }
      return allLeads;
    } else {
      // Fetch single row for Consultant
      const myLeads = await getSingleFromCloud('leads', 'user_' + userId);
      if (myLeads && Array.isArray(myLeads)) {
        return myLeads.map(l => ({ ...l, consultantId: userId }));
      }
      return myLeads;
    }
  } catch (err) {
    if (import.meta.env.DEV) console.error("Error fetching leads from cloud:", err);
    return null;
  }
};

export const getLeads = () => memoryCache.leads;

// --- LEAD REPORTS (Global) ---
export const saveLeadReports = async (reports) => {
  memoryCache.payscleep_lead_reports_v2 = reports;
  await localforage.setItem('payscleep_lead_reports_v2', encryptData(reports));
  
  try {
    await saveToCloud('leads', 'payscleep_lead_reports_v2', reports);
  } catch (err) {
    if (import.meta.env.DEV) console.error("Error saving lead reports to cloud:", err);
    if (_onSaveError) _onSaveError('Failed to sync data to cloud. Changes saved locally.');
  }
};
export const getLeadReportsAsync = () => getSingleFromCloud('leads', 'payscleep_lead_reports_v2');
export const getLeadReports = () => memoryCache.payscleep_lead_reports_v2 || [];

// --- LEAD COUNSELORS (Global) ---
export const saveLeadCounselors = async (counselors) => {
  memoryCache.payscleep_lead_counselors_v3 = counselors;
  await localforage.setItem('payscleep_lead_counselors_v3', encryptData(counselors));
  
  try {
    await saveToCloud('leads', 'payscleep_lead_counselors_v3', counselors);
  } catch (err) {
    if (import.meta.env.DEV) console.error("Error saving lead counselors to cloud:", err);
    if (_onSaveError) _onSaveError('Failed to sync data to cloud. Changes saved locally.');
  }
};
export const getLeadCounselorsAsync = () => getSingleFromCloud('leads', 'payscleep_lead_counselors_v3');
export const getLeadCounselors = () => memoryCache.payscleep_lead_counselors_v3 || [];



// --- PROFILES CACHE & FETCH ---
export const getProfilesAsync = async (forceRefresh = false) => {
  if (memoryCache.profiles && !forceRefresh) {
    return memoryCache.profiles;
  }
  try {
    const { data, error } = await supabase
      .from('profiles')
      .select('id, email, role, created_at, updated_at, updated_by')
      .order('created_at', { ascending: false });
    if (error) throw error;
    memoryCache.profiles = data || [];
    let latestRow = null;
    let latestTime = -1;
    (memoryCache.profiles || []).forEach(row => {
      const ts = row.updated_at || row.created_at;
      if (!ts) return;
      const t = new Date(ts).getTime();
      if (!Number.isNaN(t) && t > latestTime) {
        latestTime = t;
        latestRow = row;
      }
    });
    if (latestRow) {
      recordLastEdited('profiles_all', latestRow.updated_at || latestRow.created_at, latestRow.updated_by || null);
    }
    return memoryCache.profiles;
  } catch (err) {
    if (import.meta.env.DEV) console.error("Error fetching profiles:", err);
    return memoryCache.profiles || [];
  }
};

export const clearProfilesCache = () => {
  memoryCache.profiles = null;
};

// Clear all sync timestamps to force a full re-download on next sync
export const clearSyncTimestamps = async () => {
  Object.keys(syncMetadata).forEach(key => delete syncMetadata[key]);
  await localforage.removeItem('sync_metadata');
};

// Clear active session caches on logout (preserves *_backup_last_good recovery snapshots)
export const clearUserSessionCache = async () => {
  const nullKeys = new Set(['profitLoss', 'profiles', 'branchPerformanceConfig', 'sydneySalesConfig']);
  Object.keys(memoryCache).forEach((key) => {
    memoryCache[key] = nullKeys.has(key) ? null : [];
  });
  Object.keys(syncMetadata).forEach((key) => delete syncMetadata[key]);
  Object.keys(lastEditedMetadata).forEach((key) => delete lastEditedMetadata[key]);

  await Promise.all([
    ...Object.keys(memoryCache).map((key) => localforage.removeItem(key)),
    localforage.removeItem('sync_metadata'),
    localforage.removeItem('last_edited_metadata')
  ]).catch(() => {});

  lastEditedListeners.forEach((listener) => {
    try {
      listener();
    } catch (e) {}
  });
};

// --- VALUE VALIDATION HELPERS (DATA LOSS PREVENTION) ---
export const hasBranchPerformanceValues = (rows) => {
  if (!rows || !Array.isArray(rows) || rows.length === 0) return false;
  return rows.some(row => 
    Object.keys(row).some(k => {
      if (k === 'month' || k === 'totals') return false;
      const b = row[k];
      if (typeof b === 'object' && b !== null) {
        return Object.values(b).some(val => val !== undefined && val !== null && val !== '' && Number(val) > 0);
      }
      return false;
    })
  );
};

export const hasSydneySalesValues = (rows) => {
  if (!rows || !Array.isArray(rows) || rows.length === 0) return false;
  return rows.some(row => 
    Object.keys(row).some(k => {
      if (k === 'month' || k === 'total') return false;
      const val = row[k];
      return val !== undefined && val !== null && val !== '' && Number(val) > 0;
    })
  );
};

export const countBranchPerformanceNonZeroCells = (rows) => {
  if (!rows || !Array.isArray(rows) || rows.length === 0) return 0;
  let count = 0;
  rows.forEach(row => {
    if (!row || typeof row !== 'object') return;
    Object.keys(row).forEach(k => {
      if (k === 'month' || k === 'totals') return;
      const b = row[k];
      if (typeof b === 'object' && b !== null) {
        Object.values(b).forEach(val => {
          if (val !== undefined && val !== null && val !== '' && Number(val) > 0) {
            count++;
          }
        });
      }
    });
  });
  return count;
};

export const countSydneySalesNonZeroCells = (rows) => {
  if (!rows || !Array.isArray(rows) || rows.length === 0) return 0;
  let count = 0;
  rows.forEach(row => {
    if (!row || typeof row !== 'object') return;
    Object.keys(row).forEach(k => {
      if (k === 'month' || k === 'total') return;
      const val = row[k];
      if (val !== undefined && val !== null && val !== '' && Number(val) > 0) {
        count++;
      }
    });
  });
  return count;
};

// --- BRANCH PERFORMANCE ---
export const saveBranchPerformance = async (data, force = false) => {
  if (!data || !Array.isArray(data)) return false;
  const hasValues = hasBranchPerformanceValues(data);

  // Safeguard: Never accidentally wipe existing valid data with an empty save unless explicitly forced
  if (!hasValues && !force) {
    const existing = memoryCache.branchPerformance || [];
    if (hasBranchPerformanceValues(existing)) {
      console.warn("Prevented saving empty branch performance data over existing non-empty data.");
      return false;
    }
  }

  memoryCache.branchPerformance = data;
  await localforage.setItem('branchPerformance', encryptData(data));

  // If this payload has valid numbers, also persist a snapshot to the permanent backup slots
  if (hasValues) {
    await localforage.setItem('branchPerformance_backup_last_good', encryptData(data));
  }

  try {
    const { data: { session } } = await supabase.auth.getSession();
    const userId = session?.user?.id;
    const savedPrimary = await saveToCloud('leads', 'branchPerformance_v1', data, userId);

    // Save cloud snapshot copy that is never overwritten by empty data
    if (hasValues && savedPrimary) {
      await saveToCloud('leads', 'branchPerformance_last_good', data, userId);
    }
    return savedPrimary;
  } catch (err) {
    if (import.meta.env.DEV) console.error("Error saving branch performance to cloud:", err);
    if (_onSaveError) _onSaveError('Failed to sync data to cloud. Changes saved locally.');
    return false;
  }
};

export const getBranchPerformanceAsync = async (forceFetch = false) => {
  let cloudData = null;

  // 1. Standard timestamp-checked fetch when not forcing
  if (!forceFetch) {
    cloudData = await getSingleFromCloud('leads', 'branchPerformance_v1');
    if (cloudData === undefined && hasBranchPerformanceValues(memoryCache.branchPerformance)) {
      return undefined;
    }
    if (Array.isArray(cloudData) && hasBranchPerformanceValues(cloudData)) {
      memoryCache.branchPerformance = cloudData;
      await localforage.setItem('branchPerformance', encryptData(cloudData));
      await localforage.setItem('branchPerformance_backup_last_good', encryptData(cloudData));
      return cloudData;
    }
  }

  // 2. Direct-fetch branchPerformance_v1 from Supabase (when forceFetch or cloudData was null/empty)
  try {
    const { data: directData, error: directError } = await supabase
      .from('leads')
      .select('data, updated_at, updated_by')
      .eq('id', 'branchPerformance_v1')
      .maybeSingle();
    if (!directError && directData?.data) {
      const decrypted = decryptData(directData.data);
      if (Array.isArray(decrypted) && hasBranchPerformanceValues(decrypted)) {
        if (directData.updated_at) {
          syncMetadata['leads_branchPerformance_v1'] = directData.updated_at;
          await localforage.setItem('sync_metadata', syncMetadata);
          recordLastEdited('leads_branchPerformance_v1', directData.updated_at, directData.updated_by);
        }
        memoryCache.branchPerformance = decrypted;
        await localforage.setItem('branchPerformance', encryptData(decrypted));
        await localforage.setItem('branchPerformance_backup_last_good', encryptData(decrypted));
        return decrypted;
      }
    }
  } catch (e) {
    if (import.meta.env.DEV) console.error("Error direct-fetching branch performance:", e);
  }

  // 3. Cloud Snapshot Fallback: Fetch branchPerformance_last_good from Supabase
  try {
    const { data: goodData, error: goodError } = await supabase
      .from('leads')
      .select('data')
      .eq('id', 'branchPerformance_last_good')
      .maybeSingle();
    if (!goodError && goodData?.data) {
      const decrypted = decryptData(goodData.data);
      if (Array.isArray(decrypted) && hasBranchPerformanceValues(decrypted)) {
        memoryCache.branchPerformance = decrypted;
        await localforage.setItem('branchPerformance', encryptData(decrypted));
        await localforage.setItem('branchPerformance_backup_last_good', encryptData(decrypted));
        return decrypted;
      }
    }
  } catch (e) {
    if (import.meta.env.DEV) console.error("Error fetching branch performance last_good backup:", e);
  }

  // 4. Local fallbacks only if cloud had no values
  if (memoryCache.branchPerformance && hasBranchPerformanceValues(memoryCache.branchPerformance)) {
    return memoryCache.branchPerformance;
  }

  const local = await localforage.getItem('branchPerformance');
  if (local) {
    const decrypted = decryptData(local);
    if (decrypted && hasBranchPerformanceValues(decrypted)) {
      memoryCache.branchPerformance = decrypted;
      return decrypted;
    }
  }

  const localBackup = await localforage.getItem('branchPerformance_backup_last_good');
  if (localBackup) {
    const decryptedBackup = decryptData(localBackup);
    if (decryptedBackup && hasBranchPerformanceValues(decryptedBackup)) {
      memoryCache.branchPerformance = decryptedBackup;
      return decryptedBackup;
    }
  }

  return (Array.isArray(cloudData) && cloudData.length > 0) ? cloudData : (memoryCache.branchPerformance || []);
};

export const restoreBranchPerformanceFromBackup = async () => {
  let cloudLive = null;
  let cloudBackup = null;
  let cloudConfig = null;
  let localBackup = null;

  try {
    const [liveRes, backupRes, configRes, localItem] = await Promise.all([
      supabase.from('leads').select('data').eq('id', 'branchPerformance_v1').maybeSingle(),
      supabase.from('leads').select('data').eq('id', 'branchPerformance_last_good').maybeSingle(),
      supabase.from('leads').select('data').eq('id', 'branchPerformanceConfig_v1').maybeSingle(),
      localforage.getItem('branchPerformance_backup_last_good')
    ]);

    if (!liveRes.error && liveRes.data?.data) {
      const dec = decryptData(liveRes.data.data);
      if (Array.isArray(dec)) cloudLive = dec;
    }
    if (!backupRes.error && backupRes.data?.data) {
      const dec = decryptData(backupRes.data.data);
      if (Array.isArray(dec)) cloudBackup = dec;
    }
    if (!configRes.error && configRes.data?.data) {
      const dec = decryptData(configRes.data.data);
      if (Array.isArray(dec) && dec.length > 0) cloudConfig = dec;
    }
    if (localItem) {
      const dec = decryptData(localItem);
      if (Array.isArray(dec)) localBackup = dec;
    }
  } catch (e) {
    if (import.meta.env.DEV) console.error("Error reading backups:", e);
  }

  const liveCloudCount = countBranchPerformanceNonZeroCells(cloudLive);
  const candidates = [
    { source: 'cloud_live', data: cloudLive, count: liveCloudCount },
    { source: 'cloud_backup', data: cloudBackup, count: countBranchPerformanceNonZeroCells(cloudBackup) },
    { source: 'local_backup', data: localBackup, count: countBranchPerformanceNonZeroCells(localBackup) }
  ];

  // Pick highest non-zero cell count (tie-breaker priority: cloud_live > cloud_backup > local_backup)
  let best = candidates[0];
  for (let i = 1; i < candidates.length; i++) {
    if (candidates[i].count > best.count) {
      best = candidates[i];
    }
  }

  if (!best.data || best.count === 0) {
    return null;
  }

  memoryCache.branchPerformance = best.data;
  await localforage.setItem('branchPerformance', encryptData(best.data));
  await localforage.setItem('branchPerformance_backup_last_good', encryptData(best.data));

  if (cloudConfig && cloudConfig.length > 0) {
    memoryCache.branchPerformanceConfig = cloudConfig;
    await localforage.setItem('branchPerformanceConfig', encryptData(cloudConfig));
  }

  // Only push back to cloud if we actually recovered richer data than cloud live
  if (best.count > liveCloudCount) {
    await saveBranchPerformance(best.data, true);
  }

  return {
    data: best.data,
    config: cloudConfig || getBranchPerformanceConfig(),
    source: best.source
  };
};

export const getBranchPerformance = () => memoryCache.branchPerformance || [];

export const saveBranchPerformanceConfig = async (data) => {
  if (!data || !Array.isArray(data)) return;
  memoryCache.branchPerformanceConfig = data;
  await localforage.setItem('branchPerformanceConfig', encryptData(data));
  try {
    const { data: { session } } = await supabase.auth.getSession();
    const userId = session?.user?.id;
    await saveToCloud('leads', 'branchPerformanceConfig_v1', data, userId);
  } catch (err) {
    if (import.meta.env.DEV) console.error("Error saving branch performance config to cloud:", err);
    if (_onSaveError) _onSaveError('Failed to sync data to cloud. Changes saved locally.');
  }
};
export const getBranchPerformanceConfigAsync = async (forceFetch = false) => {
  if (!forceFetch) {
    const cloudConfig = await getSingleFromCloud('leads', 'branchPerformanceConfig_v1');
    if (cloudConfig === undefined && Array.isArray(memoryCache.branchPerformanceConfig) && memoryCache.branchPerformanceConfig.length > 0) {
      return undefined;
    }
    if (Array.isArray(cloudConfig) && cloudConfig.length > 0) {
      memoryCache.branchPerformanceConfig = cloudConfig;
      await localforage.setItem('branchPerformanceConfig', encryptData(cloudConfig));
      return cloudConfig;
    }
  }

  try {
    const { data: directData, error: directError } = await supabase
      .from('leads')
      .select('data, updated_at, updated_by')
      .eq('id', 'branchPerformanceConfig_v1')
      .maybeSingle();
    if (!directError && directData?.data) {
      const decrypted = decryptData(directData.data);
      if (Array.isArray(decrypted) && decrypted.length > 0) {
        if (directData.updated_at) {
          syncMetadata['leads_branchPerformanceConfig_v1'] = directData.updated_at;
          await localforage.setItem('sync_metadata', syncMetadata);
          recordLastEdited('leads_branchPerformanceConfig_v1', directData.updated_at, directData.updated_by);
        }
        memoryCache.branchPerformanceConfig = decrypted;
        await localforage.setItem('branchPerformanceConfig', encryptData(decrypted));
        return decrypted;
      }
    }
  } catch (e) {
    if (import.meta.env.DEV) console.error("Error direct-fetching branch performance config:", e);
  }

  if (memoryCache.branchPerformanceConfig && memoryCache.branchPerformanceConfig.length > 0) {
    return memoryCache.branchPerformanceConfig;
  }
  const local = await localforage.getItem('branchPerformanceConfig');
  if (local) {
    const decrypted = decryptData(local);
    if (decrypted && decrypted.length > 0) {
      memoryCache.branchPerformanceConfig = decrypted;
      return decrypted;
    }
  }
  return null;
};
export const getBranchPerformanceConfig = () => (memoryCache.branchPerformanceConfig && memoryCache.branchPerformanceConfig.length > 0) ? memoryCache.branchPerformanceConfig : null;

// --- SYDNEY SALES SUMMARY ---
export const saveSydneySales = async (data, force = false) => {
  if (!data || !Array.isArray(data)) return false;
  const hasValues = hasSydneySalesValues(data);

  // Safeguard: Never accidentally wipe existing valid data with an empty save unless explicitly forced
  if (!hasValues && !force) {
    const existing = memoryCache.sydneySalesSummary || [];
    if (hasSydneySalesValues(existing)) {
      console.warn("Prevented saving empty sydney sales data over existing non-empty data.");
      return false;
    }
  }

  memoryCache.sydneySalesSummary = data;
  await localforage.setItem('sydneySalesSummary', encryptData(data));

  // If this payload has valid numbers, also persist a snapshot to the permanent backup slots
  if (hasValues) {
    await localforage.setItem('sydneySalesSummary_backup_last_good', encryptData(data));
  }

  try {
    const { data: { session } } = await supabase.auth.getSession();
    const userId = session?.user?.id;
    const savedPrimary = await saveToCloud('leads', 'sydneySalesSummary_v1', data, userId);

    // Save cloud snapshot copy that is never overwritten by empty data
    if (hasValues && savedPrimary) {
      await saveToCloud('leads', 'sydneySalesSummary_last_good', data, userId);
    }
    return savedPrimary;
  } catch (err) {
    if (import.meta.env.DEV) console.error("Error saving sydney sales to cloud:", err);
    if (_onSaveError) _onSaveError('Failed to sync data to cloud. Changes saved locally.');
    return false;
  }
};

export const getSydneySalesAsync = async (forceFetch = false) => {
  let cloudData = null;

  // 1. Standard timestamp-checked fetch when not forcing
  if (!forceFetch) {
    cloudData = await getSingleFromCloud('leads', 'sydneySalesSummary_v1');
    if (cloudData === undefined && hasSydneySalesValues(memoryCache.sydneySalesSummary)) {
      return undefined;
    }
    if (Array.isArray(cloudData) && hasSydneySalesValues(cloudData)) {
      memoryCache.sydneySalesSummary = cloudData;
      await localforage.setItem('sydneySalesSummary', encryptData(cloudData));
      await localforage.setItem('sydneySalesSummary_backup_last_good', encryptData(cloudData));
      return cloudData;
    }
  }

  // 2. Direct-fetch sydneySalesSummary_v1 from Supabase
  try {
    const { data: directData, error: directError } = await supabase
      .from('leads')
      .select('data, updated_at, updated_by')
      .eq('id', 'sydneySalesSummary_v1')
      .maybeSingle();
    if (!directError && directData?.data) {
      const decrypted = decryptData(directData.data);
      if (Array.isArray(decrypted) && hasSydneySalesValues(decrypted)) {
        if (directData.updated_at) {
          syncMetadata['leads_sydneySalesSummary_v1'] = directData.updated_at;
          await localforage.setItem('sync_metadata', syncMetadata);
          recordLastEdited('leads_sydneySalesSummary_v1', directData.updated_at, directData.updated_by);
        }
        memoryCache.sydneySalesSummary = decrypted;
        await localforage.setItem('sydneySalesSummary', encryptData(decrypted));
        await localforage.setItem('sydneySalesSummary_backup_last_good', encryptData(decrypted));
        return decrypted;
      }
    }
  } catch (e) {
    if (import.meta.env.DEV) console.error("Error direct-fetching sydney sales:", e);
  }

  // 3. Cloud Snapshot Fallback: Fetch sydneySalesSummary_last_good from Supabase
  try {
    const { data: goodData, error: goodError } = await supabase
      .from('leads')
      .select('data')
      .eq('id', 'sydneySalesSummary_last_good')
      .maybeSingle();
    if (!goodError && goodData?.data) {
      const decrypted = decryptData(goodData.data);
      if (Array.isArray(decrypted) && hasSydneySalesValues(decrypted)) {
        memoryCache.sydneySalesSummary = decrypted;
        await localforage.setItem('sydneySalesSummary', encryptData(decrypted));
        await localforage.setItem('sydneySalesSummary_backup_last_good', encryptData(decrypted));
        return decrypted;
      }
    }
  } catch (e) {
    if (import.meta.env.DEV) console.error("Error fetching sydney sales last_good backup:", e);
  }

  // 4. Local fallbacks only if cloud had no values
  if (memoryCache.sydneySalesSummary && hasSydneySalesValues(memoryCache.sydneySalesSummary)) {
    return memoryCache.sydneySalesSummary;
  }

  const local = await localforage.getItem('sydneySalesSummary');
  if (local) {
    const decrypted = decryptData(local);
    if (decrypted && hasSydneySalesValues(decrypted)) {
      memoryCache.sydneySalesSummary = decrypted;
      return decrypted;
    }
  }

  const localBackup = await localforage.getItem('sydneySalesSummary_backup_last_good');
  if (localBackup) {
    const decryptedBackup = decryptData(localBackup);
    if (decryptedBackup && hasSydneySalesValues(decryptedBackup)) {
      memoryCache.sydneySalesSummary = decryptedBackup;
      return decryptedBackup;
    }
  }

  return (Array.isArray(cloudData) && cloudData.length > 0) ? cloudData : (memoryCache.sydneySalesSummary || []);
};

export const restoreSydneySalesFromBackup = async () => {
  let cloudLive = null;
  let cloudBackup = null;
  let cloudConfig = null;
  let localBackup = null;

  try {
    const [liveRes, backupRes, configRes, localItem] = await Promise.all([
      supabase.from('leads').select('data').eq('id', 'sydneySalesSummary_v1').maybeSingle(),
      supabase.from('leads').select('data').eq('id', 'sydneySalesSummary_last_good').maybeSingle(),
      supabase.from('leads').select('data').eq('id', 'sydneySalesConfig_v1').maybeSingle(),
      localforage.getItem('sydneySalesSummary_backup_last_good')
    ]);

    if (!liveRes.error && liveRes.data?.data) {
      const dec = decryptData(liveRes.data.data);
      if (Array.isArray(dec)) cloudLive = dec;
    }
    if (!backupRes.error && backupRes.data?.data) {
      const dec = decryptData(backupRes.data.data);
      if (Array.isArray(dec)) cloudBackup = dec;
    }
    if (!configRes.error && configRes.data?.data) {
      const dec = decryptData(configRes.data.data);
      if (Array.isArray(dec) && dec.length > 0) cloudConfig = dec;
    }
    if (localItem) {
      const dec = decryptData(localItem);
      if (Array.isArray(dec)) localBackup = dec;
    }
  } catch (e) {
    if (import.meta.env.DEV) console.error("Error reading sydney sales backups:", e);
  }

  const liveCloudCount = countSydneySalesNonZeroCells(cloudLive);
  const candidates = [
    { source: 'cloud_live', data: cloudLive, count: liveCloudCount },
    { source: 'cloud_backup', data: cloudBackup, count: countSydneySalesNonZeroCells(cloudBackup) },
    { source: 'local_backup', data: localBackup, count: countSydneySalesNonZeroCells(localBackup) }
  ];

  let best = candidates[0];
  for (let i = 1; i < candidates.length; i++) {
    if (candidates[i].count > best.count) {
      best = candidates[i];
    }
  }

  if (!best.data || best.count === 0) {
    return null;
  }

  memoryCache.sydneySalesSummary = best.data;
  await localforage.setItem('sydneySalesSummary', encryptData(best.data));
  await localforage.setItem('sydneySalesSummary_backup_last_good', encryptData(best.data));

  if (cloudConfig && cloudConfig.length > 0) {
    memoryCache.sydneySalesConfig = cloudConfig;
    await localforage.setItem('sydneySalesConfig', encryptData(cloudConfig));
  }

  if (best.count > liveCloudCount) {
    await saveSydneySales(best.data, true);
  }

  return {
    data: best.data,
    config: cloudConfig || getSydneySalesConfig(),
    source: best.source
  };
};

export const getSydneySales = () => memoryCache.sydneySalesSummary || [];

export const saveSydneySalesConfig = async (data) => {
  if (!data || !Array.isArray(data)) return;
  memoryCache.sydneySalesConfig = data;
  await localforage.setItem('sydneySalesConfig', encryptData(data));
  try {
    const { data: { session } } = await supabase.auth.getSession();
    const userId = session?.user?.id;
    await saveToCloud('leads', 'sydneySalesConfig_v1', data, userId);
  } catch (err) {
    if (import.meta.env.DEV) console.error("Error saving sydney sales config to cloud:", err);
    if (_onSaveError) _onSaveError('Failed to sync data to cloud. Changes saved locally.');
  }
};
export const getSydneySalesConfigAsync = async (forceFetch = false) => {
  if (!forceFetch) {
    const cloudConfig = await getSingleFromCloud('leads', 'sydneySalesConfig_v1');
    if (cloudConfig === undefined && Array.isArray(memoryCache.sydneySalesConfig) && memoryCache.sydneySalesConfig.length > 0) {
      return undefined;
    }
    if (Array.isArray(cloudConfig) && cloudConfig.length > 0) {
      memoryCache.sydneySalesConfig = cloudConfig;
      await localforage.setItem('sydneySalesConfig', encryptData(cloudConfig));
      return cloudConfig;
    }
  }

  try {
    const { data: directData, error: directError } = await supabase
      .from('leads')
      .select('data, updated_at, updated_by')
      .eq('id', 'sydneySalesConfig_v1')
      .maybeSingle();
    if (!directError && directData?.data) {
      const decrypted = decryptData(directData.data);
      if (Array.isArray(decrypted) && decrypted.length > 0) {
        if (directData.updated_at) {
          syncMetadata['leads_sydneySalesConfig_v1'] = directData.updated_at;
          await localforage.setItem('sync_metadata', syncMetadata);
          recordLastEdited('leads_sydneySalesConfig_v1', directData.updated_at, directData.updated_by);
        }
        memoryCache.sydneySalesConfig = decrypted;
        await localforage.setItem('sydneySalesConfig', encryptData(decrypted));
        return decrypted;
      }
    }
  } catch (e) {
    if (import.meta.env.DEV) console.error("Error direct-fetching sydney sales config:", e);
  }

  if (memoryCache.sydneySalesConfig && memoryCache.sydneySalesConfig.length > 0) {
    return memoryCache.sydneySalesConfig;
  }
  const local = await localforage.getItem('sydneySalesConfig');
  if (local) {
    const decrypted = decryptData(local);
    if (decrypted && decrypted.length > 0) {
      memoryCache.sydneySalesConfig = decrypted;
      return decrypted;
    }
  }
  return null;
};
export const getSydneySalesConfig = () => (memoryCache.sydneySalesConfig && memoryCache.sydneySalesConfig.length > 0) ? memoryCache.sydneySalesConfig : null;

