/**
 * PortfolioContext.jsx
 * Single source of truth for all portfolio data with:
 * - Hybrid IndexedDB + Compact localStorage persistence (immune to QuotaExceededError)
 * - Scoped Non-Destructive Merging & Per-Collection Deletion Tombstones
 * - React-18 Safe Deterministic Updates + BroadcastChannel Multi-Tab Sync
 * - Cold-Start Retry API Wrapper + 11-Section Cloud Reconciliation Engine
 */
import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { mockPortfolioData } from '../mockData';
import {
  getApiUrl,
  getCachedResumeData,
  getCachedResumeFilename,
  hydrateCachedResumeFromIdb,
  saveCachedResumeData,
  clearCachedResumeData,
} from '../apiConfig';
import {
  persistSnapshot,
  sanitizeCompactForInitialRender,
  loadFullSnapshot,
  idbGet,
  idbSet,
  IDB_KEYS,
} from '../utils/persistentStorage';
import { ACCESS_TOKEN_KEY, rotateAccessToken } from '../utils/tokenRefresh';

const PortfolioContext = createContext(null);

const STORAGE_KEY = 'muthu_portfolio_v9';
const DELETED_MAP_KEY = 'muthu_deleted_map_v10';

// Clear legacy polluted cache keys safely
try {
  [
    'muthu_portfolio_v8',
    'muthu_portfolio_v7',
    'muthu_portfolio_v6',
    'muthu_portfolio_v5',
    'muthu_portfolio_v4',
    'muthu_portfolio_v3',
    'muthu_portfolio_data_v2',
    'muthu_portfolio_data',
    'muthu_deleted_ids_v8',
    'muthu_deleted_map_v9',
  ].forEach((k) => localStorage.removeItem(k));
} catch (_) {}

// ─── Scoped Deletion Tombstone Map ({ [collectionKey]: string[] }) ──────────
const loadDeletedMap = () => {
  try {
    const raw = localStorage.getItem(DELETED_MAP_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    }
  } catch (_) {}
  return {};
};

const saveDeletedMap = (mapObj) => {
  try {
    localStorage.setItem(DELETED_MAP_KEY, JSON.stringify(mapObj));
  } catch (_) {}
  idbSet(IDB_KEYS.DELETED_IDS, mapObj);
};

const getDeletedIds = (collectionKey) => {
  const mapObj = loadDeletedMap();
  const list = mapObj[collectionKey];
  return new Set(Array.isArray(list) ? list.map(String) : []);
};

const addDeletedId = (collectionKey, id) => {
  if (!collectionKey || !id) return;
  const mapObj = loadDeletedMap();
  const set = new Set(Array.isArray(mapObj[collectionKey]) ? mapObj[collectionKey].map(String) : []);
  set.add(String(id));
  mapObj[collectionKey] = Array.from(set);
  saveDeletedMap(mapObj);
};

const removeDeletedId = (collectionKey, id) => {
  if (!collectionKey || !id) return;
  const mapObj = loadDeletedMap();
  if (!Array.isArray(mapObj[collectionKey])) return;
  mapObj[collectionKey] = mapObj[collectionKey].filter((item) => String(item) !== String(id));
  saveDeletedMap(mapObj);
};

const countPendingDeletions = () => {
  const mapObj = loadDeletedMap();
  return Object.values(mapObj).reduce(
    (sum, arr) => sum + (Array.isArray(arr) ? arr.filter(isNumericId).length : 0),
    0
  );
};

const isNumericId = (id) => {
  if (id === null || id === undefined) return false;
  const num = Number(id);
  return !isNaN(num) && Number.isInteger(num) && num > 0 && !String(id).includes('_');
};

const normalizeOptionalUrl = (val) => {
  if (!val || typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (!trimmed || trimmed === '#') return '';
  if (/^(https?:\/\/|mailto:|\/|data:)/i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
};

const formatApiError = (errBody, status) => {
  if (!errBody) return `Server responded with status ${status}`;
  if (typeof errBody === 'string') return errBody;
  if (errBody.error) return errBody.error;
  if (errBody.detail) return errBody.detail;
  const firstKey = Object.keys(errBody)[0];
  if (firstKey) {
    const val = errBody[firstKey];
    const msg = Array.isArray(val) ? val[0] : String(val);
    return `${firstKey}: ${msg}`;
  }
  return `Request failed (${status})`;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Authenticated API wrapper with timeout protection, Render cold-start retry,
 * JWT auto-refresh, and structured error parsing.
 */
let activeWriteRequests = 0;
let writeMutationSeq = 0;

const apiRequest = async (url, method = 'GET', body = null, timeoutMs = 35000, retries = 1) => {
  const isWrite = String(method || 'GET').toUpperCase() !== 'GET';
  if (isWrite) {
    activeWriteRequests += 1;
    writeMutationSeq += 1;
  }

  let token = localStorage.getItem(ACCESS_TOKEN_KEY);
  const headers = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (body !== null && body !== undefined) headers['Content-Type'] = 'application/json';

  const makeOpts = () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const opts = { method, headers: { ...headers }, signal: controller.signal };
    if (body !== null && body !== undefined) opts.body = JSON.stringify(body);
    return { opts, timer };
  };

  try {
    for (let attempt = 0; attempt <= retries; attempt++) {
      let timer = null;
      try {
        let req = makeOpts();
        timer = req.timer;
        let res = await fetch(getApiUrl(url), req.opts);
        clearTimeout(timer);

        if (res && res.status === 401) {
          const freshToken = await rotateAccessToken();
          if (freshToken) {
            headers['Authorization'] = `Bearer ${freshToken}`;
            req = makeOpts();
            timer = req.timer;
            res = await fetch(getApiUrl(url), req.opts);
            clearTimeout(timer);
          }
        }

        const contentType = res.headers.get('content-type') || '';
        const isJson = contentType.includes('application/json');
        const parsed = isJson ? await res.json().catch(() => null) : null;

        // Retry transient 502/503/504 or HTML splash screen during Render cold start
        if (
          attempt < retries &&
          (res.status === 502 || res.status === 503 || res.status === 504 || (!isJson && res.status >= 500))
        ) {
          await sleep(1800 * (attempt + 1));
          continue;
        }

        if (res.ok) {
          return { ok: true, synced: true, status: res.status, data: parsed, error: null };
        }
        return {
          ok: false,
          synced: false,
          status: res.status,
          data: parsed,
          error: formatApiError(parsed, res.status),
        };
      } catch (err) {
        if (timer) clearTimeout(timer);
        const isTimeout = err && err.name === 'AbortError';
        if (attempt < retries && !isTimeout) {
          await sleep(1500);
          continue;
        }
        console.warn(`API ${method} ${url} failed:`, err);
        return {
          ok: false,
          synced: false,
          status: 0,
          networkError: true,
          data: null,
          error: isTimeout
            ? 'Backend server is waking up (timed out). Saved locally — retry Cloud Sync shortly.'
            : 'Unable to reach backend server. Saved locally for Cloud Sync.',
        };
      }
    }
    return { ok: false, synced: false, error: 'Request failed after retries.' };
  } finally {
    if (isWrite) {
      activeWriteRequests = Math.max(0, activeWriteRequests - 1);
      writeMutationSeq += 1;
    }
  }
};

// Auto-sequence order numbers without collisions
const assignSequentialOrders = (list = []) => {
  const seenOrders = new Set();
  let nextAvailable = 1;
  return list.map((item) => {
    let orderNum = Number(item.order ?? item.display_order);
    if (!Number.isInteger(orderNum) || orderNum <= 0 || seenOrders.has(orderNum)) {
      while (seenOrders.has(nextAvailable)) nextAvailable++;
      orderNum = nextAvailable;
    }
    seenOrders.add(orderNum);
    return { ...item, order: orderNum };
  });
};

/**
 * Non-Destructive List Merger (server-authoritative across devices):
 * - Authoritative server items are always the baseline (excluding locally pending deletes).
 * - Only genuinely unsynced offline edits/adds (_needsSync === true or temp IDs) override or append.
 * - Previously synced items that no longer exist on the server were deleted on another device
 *   and MUST be dropped locally (never resurrected or re-flagged as _needsSync).
 */
const mergeList = (collectionKey, apiItems = [], cachedItems = [], semanticKeyFn = null) => {
  const deletedSet = getDeletedIds(collectionKey);
  const apiIdSet = new Set(apiItems.map((item) => item && item.id !== undefined && item.id !== null ? String(item.id) : null).filter(Boolean));

  // Prune stale tombstones that are already absent from the server
  deletedSet.forEach((delId) => {
    if (isNumericId(delId) && !apiIdSet.has(String(delId))) {
      removeDeletedId(collectionKey, delId);
      deletedSet.delete(delId);
    }
  });

  const resultMap = new Map();
  const seenSemanticKeys = new Set();
  const cachedMap = new Map();

  (cachedItems || []).forEach((c) => {
    if (c && c.id !== undefined && c.id !== null) {
      cachedMap.set(String(c.id), c);
    }
  });

  apiItems.forEach((item, idx) => {
    const itemId = item.id || `api_${idx + 1}`;
    const key = String(itemId);
    if (deletedSet.has(key)) return;

    const cached = cachedMap.get(key);
    if (cached && cached._needsSync === true) {
      resultMap.set(key, { ...item, ...cached, id: itemId, _needsSync: true });
    } else {
      resultMap.set(key, { ...item, id: itemId, _needsSync: false, _userEdited: false });
    }

    if (semanticKeyFn) {
      const sk = semanticKeyFn(resultMap.get(key));
      if (sk) seenSemanticKeys.add(sk);
    }
  });

  (cachedItems || []).forEach((item, idx) => {
    if (!item) return;
    const isPendingLocal = item._needsSync === true || !isNumericId(item.id);
    if (!isPendingLocal) return;

    const itemId = item.id || `cache_${idx + 1}`;
    const key = String(itemId);
    if (deletedSet.has(key) || resultMap.has(key)) return;

    if (semanticKeyFn) {
      const sk = semanticKeyFn(item);
      if (sk && seenSemanticKeys.has(sk)) return;
      if (sk) seenSemanticKeys.add(sk);
    }

    resultMap.set(key, { ...item, id: itemId, _needsSync: true });
  });

  return assignSequentialOrders(Array.from(resultMap.values()));
};

const semanticKeys = {
  skills: (s) => `${(s.name || '').trim().toLowerCase()}|${(s.category || '').trim().toLowerCase()}`,
  experiences: (e) => `${(e.role || '').trim().toLowerCase()}|${(e.company || '').trim().toLowerCase()}`,
  certifications: (c) => `${(c.name || '').trim().toLowerCase()}|${(c.organization || '').trim().toLowerCase()}`,
  projects: (p) => `${(p.title || '').trim().toLowerCase()}`,
  socialLinks: (sl) => `${(sl.platform || '').trim().toLowerCase()}|${(sl.url || '').trim().toLowerCase()}`,
};

const pickEditedOrServer = (isEdited, prevVal, serverVal, fallbackVal) => {
  if (isEdited && prevVal !== undefined) return prevVal;
  if (serverVal !== undefined && serverVal !== null && serverVal !== '') return serverVal;
  if (prevVal !== undefined && prevVal !== null && prevVal !== '') return prevVal;
  return fallbackVal;
};

const formatAndMerge = (apiData, prev) => {
  if (!apiData) return prev;
  const p = apiData.profile || {};
  const a = apiData.about || {};
  const s = apiData.settings || {};
  const isMockPrev = !!prev?._isMockFallback;

  const hasUnsyncedProfile = !isMockPrev && !!prev?.profile?._needsSync;
  const hasUnsyncedAbout = !isMockPrev && !!prev?.about?._needsSync;
  const hasUnsyncedSections = !isMockPrev && !!prev?.sectionVisibility?._needsSync;
  const hasUnsyncedTheme = !isMockPrev && !!prev?.themeSettings?._needsSync;

  const profileEdited = hasUnsyncedProfile ? (prev?.profile?._userEdited || {}) : {};
  const aboutEdited = hasUnsyncedAbout ? (prev?.about?._userEdited || {}) : {};
  const sectionEdited = hasUnsyncedSections ? (prev?.sectionVisibility?._userEdited || {}) : {};
  const hasCachedResume = !!getCachedResumeData();

  const serverResume = p.resume_url;
  let mergedResumeUrl;
  if (profileEdited.resumeUrl && prev?.profile?.resumeUrl) {
    mergedResumeUrl = prev.profile.resumeUrl;
  } else if (serverResume !== undefined && serverResume !== null) {
    mergedResumeUrl = serverResume;
  } else if (hasCachedResume || prev?.profile?.resumeUrl === '/api/resume/') {
    mergedResumeUrl = prev?.profile?.resumeUrl || '/api/resume/';
  } else {
    mergedResumeUrl = prev?.profile?.resumeUrl || mockPortfolioData.profile.resumeUrl;
  }

  const apiSkills = (apiData.skills || []).map((sk, i) => ({
    id: sk.id || i + 1,
    name: sk.name,
    category: sk.category,
    icon: sk.icon || 'Code',
    order: sk.display_order ?? i + 1,
    isVisible: sk.is_visible !== false,
  }));

  const apiExp = (apiData.experiences || []).map((e, i) => ({
    id: e.id || i + 1,
    role: e.role,
    company: e.company,
    location: e.location,
    startDate: e.start_date,
    endDate: e.end_date,
    description: e.description,
    technologies: e.technologies || [],
    order: e.display_order ?? i + 1,
    isVisible: e.is_visible !== false,
  }));

  const apiCerts = (apiData.certifications || []).map((c, i) => ({
    id: c.id || i + 1,
    name: c.name,
    organization: c.organization,
    issueDate: c.issue_date,
    credentialUrl: c.credential_url,
    certificateImg: c.certificate_image || c.certificate_image_data,
    order: c.display_order ?? i + 1,
    isVisible: c.is_visible !== false,
  }));

  const apiProj = (apiData.projects || []).map((pj, i) => ({
    id: pj.id || i + 1,
    title: pj.title,
    shortDescription: pj.short_description,
    detailedDescription: pj.detailed_description,
    image: pj.project_image || pj.project_image_url,
    technologies: pj.technologies || [],
    githubUrl: pj.github_url,
    liveDemoUrl: pj.live_demo_url,
    isFeatured: !!pj.is_featured,
    isVisible: pj.is_visible !== false,
    order: pj.display_order ?? i + 1,
  }));

  const apiSocial = (apiData.social_links || []).map((sl, i) => ({
    id: sl.id || i + 1,
    platform: sl.platform,
    url: sl.url,
    icon: sl.icon,
    order: sl.display_order ?? i + 1,
    isVisible: sl.is_visible !== false,
  }));

  return {
    _isMockFallback: false,
    profile: {
      fullName: pickEditedOrServer(profileEdited.fullName, prev?.profile?.fullName, p.full_name, mockPortfolioData.profile.fullName),
      title: pickEditedOrServer(profileEdited.title, prev?.profile?.title, p.professional_title, mockPortfolioData.profile.title),
      tagline: pickEditedOrServer(profileEdited.tagline, prev?.profile?.tagline, p.tagline, mockPortfolioData.profile.tagline),
      heroDescription: pickEditedOrServer(profileEdited.heroDescription, prev?.profile?.heroDescription, p.hero_description, mockPortfolioData.profile.heroDescription),
      profileImage: pickEditedOrServer(profileEdited.profileImage, prev?.profile?.profileImage, p.profile_image || p.profile_image_url, mockPortfolioData.profile.profileImage),
      statusBadgeText: profileEdited.statusBadgeText
        ? prev.profile.statusBadgeText
        : p.status_badge_text !== undefined
        ? p.status_badge_text
        : prev?.profile?.statusBadgeText ?? mockPortfolioData.profile.statusBadgeText,
      showStatusBadge: profileEdited.showStatusBadge
        ? prev.profile.showStatusBadge
        : p.show_status_badge !== undefined
        ? p.show_status_badge
        : prev?.profile?.showStatusBadge ?? true,
      typewriterRoles: profileEdited.typewriterRoles
        ? prev.profile.typewriterRoles
        : Array.isArray(p.typewriter_roles) && p.typewriter_roles.length > 0
        ? p.typewriter_roles
        : prev?.profile?.typewriterRoles || mockPortfolioData.profile.typewriterRoles,
      heroLine1: profileEdited.heroLine1
        ? prev.profile.heroLine1
        : p.hero_line1 !== undefined
        ? p.hero_line1
        : prev?.profile?.heroLine1 ?? mockPortfolioData.profile.heroLine1,
      heroLine2: profileEdited.heroLine2
        ? prev.profile.heroLine2
        : p.hero_line2 !== undefined
        ? p.hero_line2
        : prev?.profile?.heroLine2 ?? mockPortfolioData.profile.heroLine2,
      heroLine3: profileEdited.heroLine3
        ? prev.profile.heroLine3
        : p.hero_line3 !== undefined
        ? p.hero_line3
        : prev?.profile?.heroLine3 ?? mockPortfolioData.profile.heroLine3,
      email: pickEditedOrServer(profileEdited.email, prev?.profile?.email, p.email, mockPortfolioData.profile.email),
      phone: pickEditedOrServer(profileEdited.phone, prev?.profile?.phone, p.phone, mockPortfolioData.profile.phone),
      location: pickEditedOrServer(profileEdited.location, prev?.profile?.location, p.location, mockPortfolioData.profile.location),
      resumeUrl: mergedResumeUrl,
      resumeFilename: profileEdited.resumeUrl
        ? prev?.profile?.resumeFilename || getCachedResumeFilename()
        : p.resume_filename || prev?.profile?.resumeFilename || getCachedResumeFilename(),
      showHeroButtons: profileEdited.showHeroButtons
        ? prev.profile.showHeroButtons
        : p.show_hero_buttons !== undefined
        ? p.show_hero_buttons !== false
        : prev?.profile?.showHeroButtons ?? true,
      button1Text: pickEditedOrServer(profileEdited.button1Text, prev?.profile?.button1Text, p.button1_text, 'View My Work'),
      button1Url: pickEditedOrServer(profileEdited.button1Url, prev?.profile?.button1Url, p.button1_url, '#projects'),
      button2Text: pickEditedOrServer(profileEdited.button2Text, prev?.profile?.button2Text, p.button2_text, 'Download Resume'),
      button2Url: mergedResumeUrl,
      _userEdited: profileEdited,
      _needsSync: hasUnsyncedProfile,
      _clientUpdatedAt: hasUnsyncedProfile ? prev?.profile?._clientUpdatedAt : undefined,
    },
    about: {
      heading: pickEditedOrServer(aboutEdited.heading, prev?.about?.heading, a.heading, mockPortfolioData.about.heading),
      shortDescription: pickEditedOrServer(aboutEdited.shortDescription, prev?.about?.shortDescription, a.short_description, mockPortfolioData.about.shortDescription),
      detailedDescription: pickEditedOrServer(aboutEdited.detailedDescription, prev?.about?.detailedDescription, a.detailed_description, mockPortfolioData.about.detailedDescription),
      currentFocus: pickEditedOrServer(aboutEdited.currentFocus, prev?.about?.currentFocus, a.current_focus, mockPortfolioData.about.currentFocus),
      coreTechnologies: pickEditedOrServer(aboutEdited.coreTechnologies, prev?.about?.coreTechnologies, a.core_technologies, mockPortfolioData.about.coreTechnologies),
      showResumeButton: aboutEdited.showResumeButton
        ? prev.about.showResumeButton
        : a.show_resume_button !== undefined
        ? a.show_resume_button
        : prev?.about?.showResumeButton ?? true,
      resumeUrl: mergedResumeUrl,
      _userEdited: aboutEdited,
      _needsSync: hasUnsyncedAbout,
      _clientUpdatedAt: hasUnsyncedAbout ? prev?.about?._clientUpdatedAt : undefined,
    },
    skills: mergeList('skills', apiSkills, isMockPrev ? [] : (prev?.skills || []), semanticKeys.skills),
    experiences: mergeList('experiences', apiExp, isMockPrev ? [] : (prev?.experiences || []), semanticKeys.experiences),
    certifications: mergeList('certifications', apiCerts, isMockPrev ? [] : (prev?.certifications || []), semanticKeys.certifications),
    projects: mergeList('projects', apiProj, isMockPrev ? [] : (prev?.projects || []), semanticKeys.projects),
    socialLinks: mergeList('socialLinks', apiSocial, isMockPrev ? [] : (prev?.socialLinks || []), semanticKeys.socialLinks),
    sectionVisibility: {
      hero: sectionEdited.hero !== undefined
        ? prev.sectionVisibility.hero
        : (s.show_hero !== undefined ? s.show_hero : prev?.sectionVisibility?.hero ?? true),
      about: sectionEdited.about !== undefined
        ? prev.sectionVisibility.about
        : (s.show_about !== undefined ? s.show_about : prev?.sectionVisibility?.about ?? true),
      skills: sectionEdited.skills !== undefined
        ? prev.sectionVisibility.skills
        : (s.show_skills !== undefined ? s.show_skills : prev?.sectionVisibility?.skills ?? true),
      experience: sectionEdited.experience !== undefined
        ? prev.sectionVisibility.experience
        : (s.show_experience !== undefined ? s.show_experience : prev?.sectionVisibility?.experience ?? true),
      certifications: sectionEdited.certifications !== undefined
        ? prev.sectionVisibility.certifications
        : (s.show_certifications !== undefined ? s.show_certifications : prev?.sectionVisibility?.certifications ?? true),
      projects: sectionEdited.projects !== undefined
        ? prev.sectionVisibility.projects
        : (s.show_projects !== undefined ? s.show_projects : prev?.sectionVisibility?.projects ?? true),
      contact: sectionEdited.contact !== undefined
        ? prev.sectionVisibility.contact
        : (s.show_contact !== undefined ? s.show_contact : prev?.sectionVisibility?.contact ?? true),
      footer: sectionEdited.footer !== undefined
        ? prev.sectionVisibility.footer
        : (s.show_footer !== undefined ? s.show_footer : prev?.sectionVisibility?.footer ?? true),
      _userEdited: sectionEdited,
      _needsSync: hasUnsyncedSections,
    },
    themeSettings: {
      ...(prev?.themeSettings || mockPortfolioData.themeSettings),
      themeMode: hasUnsyncedTheme
        ? prev.themeSettings.themeMode
        : (s.theme_mode || prev?.themeSettings?.themeMode || mockPortfolioData.themeSettings.themeMode),
      primaryColor: hasUnsyncedTheme
        ? prev.themeSettings.primaryColor
        : (s.primary_color || prev?.themeSettings?.primaryColor || mockPortfolioData.themeSettings.primaryColor),
      accentColor: hasUnsyncedTheme
        ? prev.themeSettings.accentColor
        : (s.accent_color || prev?.themeSettings?.accentColor || mockPortfolioData.themeSettings.accentColor),
      backgroundColor: hasUnsyncedTheme
        ? prev.themeSettings.backgroundColor
        : (s.background_color || prev?.themeSettings?.backgroundColor || mockPortfolioData.themeSettings.backgroundColor),
      textColor: hasUnsyncedTheme
        ? prev.themeSettings.textColor
        : (s.text_color || prev?.themeSettings?.textColor || mockPortfolioData.themeSettings.textColor),
      cardColor: hasUnsyncedTheme
        ? prev.themeSettings.cardColor
        : (s.card_color || prev?.themeSettings?.cardColor || mockPortfolioData.themeSettings.cardColor),
      borderRadius: hasUnsyncedTheme
        ? prev.themeSettings.borderRadius
        : (s.border_radius || prev?.themeSettings?.borderRadius || mockPortfolioData.themeSettings.borderRadius),
      _userEdited: hasUnsyncedTheme,
      _needsSync: hasUnsyncedTheme,
    },
    contact: {
      email: pickEditedOrServer(profileEdited.email, prev?.profile?.email, p.email, mockPortfolioData.contact.email),
      phone: pickEditedOrServer(profileEdited.phone, prev?.profile?.phone, p.phone, mockPortfolioData.contact.phone),
      location: pickEditedOrServer(profileEdited.location, prev?.profile?.location, p.location, mockPortfolioData.contact.location),
    },
  };
};

const loadCache = () => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return sanitizeCompactForInitialRender(JSON.parse(raw));
  } catch (_) {}
  return null;
};

const saveCache = (portfolioData) => {
  persistSnapshot(STORAGE_KEY, portfolioData);
};

// Cross-tab / Cross-window zero-latency sync via BroadcastChannel
let syncChannel = null;
try {
  if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
    syncChannel = new BroadcastChannel('muthu_portfolio_sync');
  }
} catch (_) {}

const collectionSpecs = {
  skills: {
    endpoint: '/api/admin/skills/',
    prefix: 'sk',
    prepend: false,
    toApi: (item) => ({
      name: item.name,
      category: item.category,
      icon: item.icon || 'Code',
      display_order: Number(item.order) || 1,
      is_visible: item.isVisible !== false,
    }),
  },
  experiences: {
    endpoint: '/api/admin/experience/',
    prefix: 'exp',
    prepend: true,
    toApi: (item) => ({
      role: item.role,
      company: item.company,
      location: item.location || '',
      start_date: item.startDate || '',
      end_date: item.endDate || 'Present',
      description: item.description || '',
      technologies: item.technologies || [],
      display_order: Number(item.order) || 1,
      is_visible: item.isVisible !== false,
    }),
  },
  certifications: {
    endpoint: '/api/admin/certifications/',
    prefix: 'cert',
    prepend: true,
    toApi: (item) => ({
      name: item.name,
      organization: item.organization,
      issue_date: item.issueDate || '',
      credential_url: normalizeOptionalUrl(item.credentialUrl),
      certificate_image_data: item.certificateImg || '',
      display_order: Number(item.order) || 1,
      is_visible: item.isVisible !== false,
    }),
  },
  projects: {
    endpoint: '/api/admin/projects/',
    prefix: 'proj',
    prepend: true,
    toApi: (item) => ({
      title: item.title,
      short_description: item.shortDescription || '',
      detailed_description: item.detailedDescription || '',
      project_image_url: item.image || '',
      technologies: item.technologies || [],
      github_url: normalizeOptionalUrl(item.githubUrl),
      live_demo_url: normalizeOptionalUrl(item.liveDemoUrl),
      is_featured: !!item.isFeatured,
      display_order: Number(item.order) || 1,
      is_visible: item.isVisible !== false,
    }),
  },
  socialLinks: {
    endpoint: '/api/admin/social/',
    prefix: 'soc',
    prepend: false,
    toApi: (item) => ({
      platform: item.platform,
      url: normalizeOptionalUrl(item.url) || item.url,
      icon: item.icon || item.platform?.toLowerCase() || 'Globe',
      display_order: Number(item.order) || 1,
      is_visible: item.isVisible !== false,
    }),
  },
};

const countPendingSync = (portfolioData) => {
  if (!portfolioData || portfolioData._isMockFallback) return 0;
  const listCount = ['skills', 'experiences', 'certifications', 'projects', 'socialLinks'].reduce(
    (sum, key) => sum + (portfolioData[key] || []).filter((item) => item && item._needsSync === true).length,
    0
  );
  const singletonCount =
    (portfolioData.profile?._needsSync ? 1 : 0) +
    (portfolioData.about?._needsSync ? 1 : 0) +
    (portfolioData.sectionVisibility?._needsSync ? 1 : 0) +
    (portfolioData.themeSettings?._needsSync ? 1 : 0);
  return listCount + singletonCount + countPendingDeletions();
};

export const PortfolioProvider = ({ children }) => {
  const [data, setDataRaw] = useState(() => loadCache() || { ...mockPortfolioData, _isMockFallback: true });
  const [messages, setMessages] = useState([]);
  const [loading, setLoading] = useState(true);
  const [syncStatus, setSyncStatus] = useState({
    state: 'idle',
    pendingCount: 0,
    lastSyncedAt: null,
    error: null,
  });

  const dataRef = useRef(data);
  dataRef.current = data;
  const isRefreshingRef = useRef(false);
  const lastRefreshAtRef = useRef(0);
  const hasLiveServerDataRef = useRef(false);
  const lastVersionRef = useRef(null);

  const setData = useCallback((updater) => {
    setDataRaw((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      saveCache(next);
      if (syncChannel) {
        try {
          syncChannel.postMessage({ type: 'SYNC_PORTFOLIO', payload: next });
        } catch (_) {}
      }
      return next;
    });
  }, []);

  useEffect(() => {
    const pendingCount = countPendingSync(data);
    setSyncStatus((prev) => (prev.pendingCount === pendingCount ? prev : { ...prev, pendingCount }));
  }, [data]);

  const refreshPortfolioData = useCallback(async (force = false) => {
    const now = Date.now();
    if (activeWriteRequests > 0) {
      return false;
    }
    if (!force && (isRefreshingRef.current || now - lastRefreshAtRef.current < 1500)) {
      return false;
    }
    const seqAtStart = writeMutationSeq;
    isRefreshingRef.current = true;
    lastRefreshAtRef.current = now;
    try {
      const res = await fetch(getApiUrl(`/api/portfolio/?_=${now}`), { cache: 'no-store' });
      if (res && res.ok) {
        const contentType = res.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const apiData = await res.json();
          if (activeWriteRequests > 0 || seqAtStart !== writeMutationSeq) {
            return false;
          }
          if (apiData && typeof apiData.version === 'string' && apiData.version) {
            lastVersionRef.current = apiData.version;
          }
          hasLiveServerDataRef.current = true;
          setData((prev) => formatAndMerge(apiData, prev));
          setSyncStatus((prev) => ({
            ...prev,
            state: 'connected',
            lastSyncedAt: new Date().toISOString(),
            error: null,
          }));

          if (apiData?.settings?.theme_mode && !dataRef.current?.themeSettings?._needsSync) {
            const prevDefault = localStorage.getItem('muthu_portfolio_default_theme');
            const nextDefault = apiData.settings.theme_mode;
            localStorage.setItem('muthu_portfolio_default_theme', nextDefault);
            const adminChangedDefault = prevDefault && prevDefault !== nextDefault;
            if (adminChangedDefault) {
              localStorage.removeItem('muthu_portfolio_user_selected_theme');
            }
            const manualTheme = localStorage.getItem('muthu_portfolio_user_selected_theme');
            if (!manualTheme || adminChangedDefault) {
              localStorage.setItem('muthu_portfolio_theme_mode', nextDefault);
              document.documentElement.setAttribute('data-theme', nextDefault);
              window.dispatchEvent(new CustomEvent('muthu-theme-sync', { detail: { mode: nextDefault } }));
            }
          }
          return true;
        }
      }
    } catch (err) {
      console.warn('Backend fetch failed, relying on persistent local cache:', err);
      setSyncStatus((prev) => ({ ...prev, state: 'offline', error: 'Backend waking up / offline' }));
    } finally {
      isRefreshingRef.current = false;
      setLoading(false);
    }
    return false;
  }, [setData]);

  // Hydrate full IndexedDB snapshot + binary assets first, then sync with live server
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const [, idbSnap, idbDeleted] = await Promise.all([
          hydrateCachedResumeFromIdb(),
          loadFullSnapshot(),
          idbGet(IDB_KEYS.DELETED_IDS),
        ]);
        if (!active) return;

        if (idbDeleted && typeof idbDeleted === 'object' && !Array.isArray(idbDeleted)) {
          try {
            const existing = loadDeletedMap();
            const merged = { ...existing };
            Object.entries(idbDeleted).forEach(([k, arr]) => {
              if (Array.isArray(arr)) {
                merged[k] = Array.from(new Set([...(merged[k] || []).map(String), ...arr.map(String)]));
              }
            });
            localStorage.setItem(DELETED_MAP_KEY, JSON.stringify(merged));
          } catch (_) {}
        }

        if (!hasLiveServerDataRef.current && idbSnap && typeof idbSnap === 'object') {
          setDataRaw((prev) => {
            const prevTime = Math.max(prev?.profile?._clientUpdatedAt || 0, prev?.about?._clientUpdatedAt || 0);
            const idbTime = Math.max(idbSnap?.profile?._clientUpdatedAt || 0, idbSnap?.about?._clientUpdatedAt || 0);
            const hasBinaryRestore =
              (!prev?.profile?.profileImage && idbSnap?.profile?.profileImage) ||
              (idbSnap?.projects || []).some((p, i) => p?.image && !prev?.projects?.[i]?.image) ||
              (idbSnap?.certifications || []).some((c, i) => c?.certificateImg && !prev?.certifications?.[i]?.certificateImg);

            if (idbTime >= prevTime || hasBinaryRestore) {
              return {
                ...prev,
                ...idbSnap,
                profile: { ...(prev?.profile || {}), ...(idbSnap.profile || {}) },
                about: { ...(prev?.about || {}), ...(idbSnap.about || {}) },
                sectionVisibility: { ...(prev?.sectionVisibility || {}), ...(idbSnap.sectionVisibility || {}) },
                themeSettings: { ...(prev?.themeSettings || {}), ...(idbSnap.themeSettings || {}) },
              };
            }
            return prev;
          });
        }
      } catch (_) {}
      if (active) refreshPortfolioData(true);
    })();
    return () => {
      active = false;
    };
  }, [refreshPortfolioData]);

  // Cross-tab + Cross-device live synchronization (BroadcastChannel + 3s version check + focus/wake/reconnect)
  useEffect(() => {
    let disposed = false;
    let isCheckingVersion = false;

    const checkForUpdates = async (isWakeEvent = false) => {
      if (disposed || isCheckingVersion || isRefreshingRef.current || activeWriteRequests > 0) {
        return;
      }
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

      isCheckingVersion = true;
      const seqAtStart = writeMutationSeq;
      try {
        const res = await fetch(getApiUrl(`/api/portfolio/version/?_=${Date.now()}`), {
          cache: 'no-store',
        });
        const contentType = res ? res.headers.get('content-type') || '' : '';
        if (!res || !res.ok || !contentType.includes('application/json')) {
          // Graceful fallback until backend deployment serves /api/portfolio/version/
          const elapsed = Date.now() - lastRefreshAtRef.current;
          if ((isWakeEvent && elapsed >= 5000) || elapsed >= 20000) {
            await refreshPortfolioData(false);
          }
          return;
        }
        const payload = await res.json();
        if (disposed || activeWriteRequests > 0 || seqAtStart !== writeMutationSeq) {
          return;
        }
        const serverVersion = payload && typeof payload.version === 'string' && payload.version
          ? payload.version
          : null;
        if (serverVersion && serverVersion !== lastVersionRef.current) {
          await refreshPortfolioData(true);
        }
      } catch (_) {
        // Ignore transient background network errors so cross-device polling stays silent
      } finally {
        isCheckingVersion = false;
      }
    };

    const handleBroadcast = (e) => {
      if (e?.data?.type === 'SYNC_PORTFOLIO' && e.data.payload) {
        setDataRaw(e.data.payload);
      } else if (e?.data?.type === 'SYNC_THEME' && e.data.mode) {
        document.documentElement.setAttribute('data-theme', e.data.mode);
        window.dispatchEvent(new CustomEvent('muthu-theme-sync', { detail: { mode: e.data.mode } }));
      }
    };
    if (syncChannel) {
      syncChannel.addEventListener('message', handleBroadcast);
    }

    const handleStorage = (e) => {
      if (e.key === STORAGE_KEY && e.newValue) {
        try {
          setDataRaw(sanitizeCompactForInitialRender(JSON.parse(e.newValue)));
        } catch (_) {}
      } else if (e.key === DELETED_MAP_KEY) {
        refreshPortfolioData(true);
      }
    };

    const handleWakeOrFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      checkForUpdates(true);
    };

    window.addEventListener('storage', handleStorage);
    document.addEventListener('visibilitychange', handleWakeOrFocus);
    window.addEventListener('focus', handleWakeOrFocus);
    window.addEventListener('online', handleWakeOrFocus);

    const pollTimer = window.setInterval(() => {
      checkForUpdates(false);
    }, 3000);

    return () => {
      disposed = true;
      if (syncChannel) syncChannel.removeEventListener('message', handleBroadcast);
      window.removeEventListener('storage', handleStorage);
      document.removeEventListener('visibilitychange', handleWakeOrFocus);
      window.removeEventListener('focus', handleWakeOrFocus);
      window.removeEventListener('online', handleWakeOrFocus);
      window.clearInterval(pollTimer);
    };
  }, [refreshPortfolioData]);

  const fetchMessages = useCallback(async () => {
    const result = await apiRequest('/api/admin/messages/');
    if (result.ok) {
      const list = Array.isArray(result.data) ? result.data : result.data?.results || [];
      setMessages(list);
    }
    return result;
  }, []);

  // ─── PROFILE & HERO ────────────────────────────────────────────────────────
  const updateProfile = useCallback(
    async (fields) => {
      if (typeof fields.resumeUrl === 'string' && fields.resumeUrl.startsWith('data:')) {
        saveCachedResumeData(fields.resumeUrl, fields.resumeFilename || 'Muthu_Selvam_Resume.pdf');
      } else if (fields.clearResume || fields.resumeUrl === '/Muthu_Selvam_Resume.pdf' || fields.resumeUrl === '') {
        clearCachedResumeData();
      }           

      setData((prev) => {
        const userEdited = { ...(prev?.profile?._userEdited || {}) };
        Object.keys(fields).forEach((k) => {
          if (fields[k] !== undefined) userEdited[k] = true;
        });
        const nextResumeUrl = fields.clearResume
          ? '/Muthu_Selvam_Resume.pdf'
          : fields.resumeUrl !== undefined
          ? fields.resumeUrl || '/Muthu_Selvam_Resume.pdf'
          : prev.profile.resumeUrl;
        return {
          ...prev,
          profile: {
            ...prev.profile,
            ...fields,
            resumeUrl: nextResumeUrl,
            button2Url: nextResumeUrl,
            _userEdited: userEdited,
            _needsSync: true,
            _clientUpdatedAt: Date.now(),
          },
          about: {
            ...prev.about,
            resumeUrl: nextResumeUrl,
          },
          contact: {
            ...prev.contact,
            email: fields.email ?? prev.profile.email,
            phone: fields.phone ?? prev.profile.phone,
            location: fields.location ?? prev.profile.location,
          },
        };
      });

      const apiPayload = {};
      const fieldMap = {
        fullName: 'full_name',
        title: 'professional_title',
        tagline: 'tagline',
        heroDescription: 'hero_description',
        profileImage: 'profile_image',
        email: 'email',
        phone: 'phone',
        location: 'location',
        resumeFilename: 'resume_filename',
        statusBadgeText: 'status_badge_text',
        showStatusBadge: 'show_status_badge',
        typewriterRoles: 'typewriter_roles',
        heroLine1: 'hero_line1',
        heroLine2: 'hero_line2',
        heroLine3: 'hero_line3',
        button1Text: 'button1_text',
        button1Url: 'button1_url',
        button2Text: 'button2_text',
        showHeroButtons: 'show_hero_buttons',
      };
      Object.entries(fieldMap).forEach(([clientKey, serverKey]) => {
        if (fields[clientKey] !== undefined) {
          apiPayload[serverKey] = fields[clientKey];
        }
      });
      if (fields.clearResume) {
        apiPayload.clear_resume = true;
        apiPayload.resume_url = '';
      } else if (fields.resumeUrl !== undefined) {
        apiPayload.resume_url = fields.resumeUrl;
        apiPayload.button2_url = fields.resumeUrl;
      }

      const result = await apiRequest('/api/admin/profile/', 'PUT', apiPayload);
      if (result.ok) {
        setData((prev) => ({
          ...prev,
          profile: {
            ...prev.profile,
            _needsSync: false,
            _userEdited: {},
            ...(result.data?.resume_url
              ? {
                  resumeUrl: result.data.resume_url,
                  button2Url: result.data.resume_url,
                  resumeFilename: result.data.resume_filename || prev.profile.resumeFilename,
                }
              : {}),
          },
          ...(result.data?.resume_url
            ? { about: { ...prev.about, resumeUrl: result.data.resume_url } }
            : {}),
        }));
      }
      return result;
    },
    [setData]
  );

  // ─── ABOUT ─────────────────────────────────────────────────────────────────
  const updateAbout = useCallback(
    async (fields) => {
      setData((prev) => {
        const userEdited = { ...(prev?.about?._userEdited || {}) };
        Object.keys(fields).forEach((k) => {
          if (fields[k] !== undefined) userEdited[k] = true;
        });
        return {
          ...prev,
          about: {
            ...prev.about,
            ...fields,
            _userEdited: userEdited,
            _needsSync: true,
            _clientUpdatedAt: Date.now(),
          },
        };
      });
      const payload = {};
      if (fields.heading !== undefined) payload.heading = fields.heading;
      if (fields.shortDescription !== undefined) payload.short_description = fields.shortDescription;
      if (fields.detailedDescription !== undefined) payload.detailed_description = fields.detailedDescription;
      if (fields.currentFocus !== undefined) payload.current_focus = fields.currentFocus;
      if (fields.coreTechnologies !== undefined) payload.core_technologies = fields.coreTechnologies;
      if (fields.showResumeButton !== undefined) payload.show_resume_button = fields.showResumeButton;

      const result = await apiRequest('/api/admin/about/', 'PUT', payload);
      if (result.ok) {
        setData((prev) => ({ ...prev, about: { ...prev.about, _needsSync: false, _userEdited: {} } }));
      }
      return result;
    },
    [setData]
  );

  // ─── SHARED COLLECTION MUTATION HELPERS ────────────────────────────────────
  const createCollectionItem = useCallback(
    async (collectionKey, item) => {
      const spec = collectionSpecs[collectionKey];
      const tempId = `${spec.prefix}_${Date.now()}`;
      const newItem = {
        ...item,
        id: tempId,
        isVisible: item.isVisible !== false,
        order: Number(item.order) || 1,
        _needsSync: true,
        _userEdited: true,
        _clientUpdatedAt: Date.now(),
      };

      setData((prev) => {
        const list = prev[collectionKey] || [];
        return {
          ...prev,
          [collectionKey]: spec.prepend ? [newItem, ...list] : [...list, newItem],
        };
      });

      const result = await apiRequest(spec.endpoint, 'POST', spec.toApi(newItem));
      if (result.ok && result.data?.id) {
        setData((prev) => ({
          ...prev,
          [collectionKey]: (prev[collectionKey] || []).map((entry) =>
            String(entry.id) === String(tempId)
              ? { ...entry, id: result.data.id, _needsSync: false, _userEdited: false }
              : entry
          ),
        }));
      }
      return result;
    },
    [setData]
  );

  const updateCollectionItem = useCallback(
    async (collectionKey, id, fields) => {
      const spec = collectionSpecs[collectionKey];
      const existing = (dataRef.current?.[collectionKey] || []).find((entry) => String(entry.id) === String(id));
      if (!existing) {
        return { ok: false, synced: false, error: 'Item not found locally.' };
      }

      const updatedItem = {
        ...existing,
        ...fields,
        _needsSync: true,
        _userEdited: true,
        _clientUpdatedAt: Date.now(),
      };

      setData((prev) => ({
        ...prev,
        [collectionKey]: (prev[collectionKey] || []).map((entry) =>
          String(entry.id) === String(id) ? updatedItem : entry
        ),
      }));

      if (isNumericId(id)) {
        const result = await apiRequest(`${spec.endpoint}${id}/`, 'PUT', spec.toApi(updatedItem));
        if (result.ok) {
          setData((prev) => ({
            ...prev,
            [collectionKey]: (prev[collectionKey] || []).map((entry) =>
              String(entry.id) === String(id) ? { ...entry, _needsSync: false, _userEdited: false } : entry
            ),
          }));
        }
        return result;
      }

      // If item was offline temp ID, promote it to a real backend record now
      const createRes = await apiRequest(spec.endpoint, 'POST', spec.toApi(updatedItem));
      if (createRes.ok && createRes.data?.id) {
        setData((prev) => ({
          ...prev,
          [collectionKey]: (prev[collectionKey] || []).map((entry) =>
            String(entry.id) === String(id)
              ? { ...entry, id: createRes.data.id, _needsSync: false, _userEdited: false }
              : entry
          ),
        }));
      }
      return createRes;
    },
    [setData]
  );

  const deleteCollectionItem = useCallback(
    async (collectionKey, id) => {
      const spec = collectionSpecs[collectionKey];
      addDeletedId(collectionKey, id);
      setData((prev) => ({
        ...prev,
        [collectionKey]: (prev[collectionKey] || []).filter((entry) => String(entry.id) !== String(id)),
      }));
      if (isNumericId(id)) {
        const res = await apiRequest(`${spec.endpoint}${id}/`, 'DELETE');
        if (res.ok || res.status === 404) {
          removeDeletedId(collectionKey, id);
        }
        return res;
      }
      removeDeletedId(collectionKey, id);
      return { ok: true, synced: true, status: 204 };
    },
    [setData]
  );

  const addSkill = useCallback((s) => createCollectionItem('skills', s), [createCollectionItem]);
  const updateSkill = useCallback((id, f) => updateCollectionItem('skills', id, f), [updateCollectionItem]);
  const deleteSkill = useCallback((id) => deleteCollectionItem('skills', id), [deleteCollectionItem]);

  const addExperience = useCallback((e) => createCollectionItem('experiences', e), [createCollectionItem]);
  const updateExperience = useCallback((id, f) => updateCollectionItem('experiences', id, f), [updateCollectionItem]);
  const deleteExperience = useCallback((id) => deleteCollectionItem('experiences', id), [deleteCollectionItem]);

  const addCertification = useCallback((c) => createCollectionItem('certifications', c), [createCollectionItem]);
  const updateCertification = useCallback((id, f) => updateCollectionItem('certifications', id, f), [updateCollectionItem]);
  const deleteCertification = useCallback((id) => deleteCollectionItem('certifications', id), [deleteCollectionItem]);

  const addProject = useCallback((p) => createCollectionItem('projects', p), [createCollectionItem]);
  const updateProject = useCallback((id, f) => updateCollectionItem('projects', id, f), [updateCollectionItem]);
  const deleteProject = useCallback((id) => deleteCollectionItem('projects', id), [deleteCollectionItem]);

  const addSocialLink = useCallback((sl) => createCollectionItem('socialLinks', sl), [createCollectionItem]);
  const updateSocialLink = useCallback((id, f) => updateCollectionItem('socialLinks', id, f), [updateCollectionItem]);
  const deleteSocialLink = useCallback((id) => deleteCollectionItem('socialLinks', id), [deleteCollectionItem]);

  // ─── SECTION VISIBILITY & THEME ────────────────────────────────────────────
  const toggleSection = useCallback(
    async (key) => {
      const currentValue = dataRef.current?.sectionVisibility?.[key] !== false;
      const nextValue = !currentValue;

      setData((prev) => {
        const userEdited = { ...(prev.sectionVisibility?._userEdited || {}), [key]: true };
        return {
          ...prev,
          sectionVisibility: {
            ...(prev.sectionVisibility || {}),
            [key]: nextValue,
            _userEdited: userEdited,
            _needsSync: true,
          },
        };
      });

      const fieldMap = {
        hero: 'show_hero',
        about: 'show_about',
        skills: 'show_skills',
        experience: 'show_experience',
        certifications: 'show_certifications',
        projects: 'show_projects',
        contact: 'show_contact',
        footer: 'show_footer',
      };

      if (fieldMap[key]) {
        const res = await apiRequest('/api/admin/settings/', 'PUT', { [fieldMap[key]]: nextValue });
        if (res.ok) {
          setData((prev) => {
            const nextEdited = { ...(prev.sectionVisibility?._userEdited || {}) };
            delete nextEdited[key];
            return {
              ...prev,
              sectionVisibility: {
                ...(prev.sectionVisibility || {}),
                _userEdited: nextEdited,
                _needsSync: Object.keys(nextEdited).length > 0,
              },
            };
          });
        }
        return res;
      }
      return { ok: false, synced: false };
    },
    [setData]
  );

  const updateThemeSettings = useCallback(
    async (newSettings) => {
      setData((prev) => ({
        ...prev,
        themeSettings: {
          ...(prev.themeSettings || {}),
          ...newSettings,
          _userEdited: true,
          _needsSync: true,
        },
      }));

      if (newSettings.themeMode) {
        localStorage.setItem('muthu_portfolio_default_theme', newSettings.themeMode);
        localStorage.setItem('muthu_portfolio_theme_mode', newSettings.themeMode);
        document.documentElement.setAttribute('data-theme', newSettings.themeMode);
        window.dispatchEvent(new CustomEvent('muthu-theme-sync', { detail: { mode: newSettings.themeMode } }));
        if (syncChannel) {
          try {
            syncChannel.postMessage({ type: 'SYNC_THEME', mode: newSettings.themeMode });
          } catch (_) {}
        }
      }

      const res = await apiRequest('/api/admin/settings/', 'PUT', {
        theme_mode: newSettings.themeMode,
        primary_color: newSettings.primaryColor,
        accent_color: newSettings.accentColor,
        background_color: newSettings.backgroundColor,
        text_color: newSettings.textColor,
        card_color: newSettings.cardColor,
        border_radius: newSettings.borderRadius,
      });
      if (res.ok) {
        setData((prev) => ({
          ...prev,
          themeSettings: { ...(prev.themeSettings || {}), _userEdited: false, _needsSync: false },
        }));
      }
      return res;
    },
    [setData]
  );

  // ─── FULL CLOUD SYNC ENGINE (Reconciles pending local edits & pulls live server state) ─
  const syncAllToCloud = useCallback(async () => {
    const token = localStorage.getItem(ACCESS_TOKEN_KEY);
    if (!token) {
      return { ok: false, error: 'Admin login required to sync to Cloud Database.' };
    }

    const serverSemanticKey = (collectionKey, row) => {
      if (!row) return '';
      if (collectionKey === 'skills') {
        return `${(row.name || '').trim().toLowerCase()}|${(row.category || '').trim().toLowerCase()}`;
      }
      if (collectionKey === 'experiences') {
        return `${(row.role || '').trim().toLowerCase()}|${(row.company || '').trim().toLowerCase()}`;
      }
      if (collectionKey === 'certifications') {
        return `${(row.name || '').trim().toLowerCase()}|${(row.organization || '').trim().toLowerCase()}`;
      }
      if (collectionKey === 'projects') {
        return `${(row.title || '').trim().toLowerCase()}`;
      }
      if (collectionKey === 'socialLinks') {
        return `${(row.platform || '').trim().toLowerCase()}|${(row.url || '').trim().toLowerCase()}`;
      }
      return '';
    };

    setSyncStatus((prev) => ({ ...prev, state: 'syncing', error: null }));
    const current = dataRef.current;
    let errors = [];
    let syncedCount = 0;

    // 1. Fetch live backend snapshot to detect existing records & pending server deletions
    let serverSnapshot = null;
    try {
      const snapRes = await fetch(getApiUrl(`/api/portfolio/?_=${Date.now()}`), { cache: 'no-store' });
      if (snapRes.ok) serverSnapshot = await snapRes.json();
    } catch (_) {}

    // 2. Sync Profile & Hero only when locally pending unsynced edits exist
    const cachedResumeB64 = getCachedResumeData() || (await hydrateCachedResumeFromIdb());
    if (current.profile?._needsSync) {
      const profilePayload = {
        ...current.profile,
        resumeUrl: cachedResumeB64 || current.profile?.resumeUrl,
        resumeFilename: getCachedResumeFilename(),
      };
      delete profilePayload._userEdited;
      delete profilePayload._clientUpdatedAt;
      delete profilePayload._needsSync;
      const pRes = await updateProfile(profilePayload);
      if (pRes.ok) syncedCount++;
      else errors.push(`Profile/Hero: ${pRes.error}`);
    }

    // 3. Sync About only when locally pending unsynced edits exist
    if (current.about?._needsSync) {
      const aboutPayload = { ...(current.about || {}) };
      delete aboutPayload._userEdited;
      delete aboutPayload._clientUpdatedAt;
      delete aboutPayload._needsSync;
      const aRes = await updateAbout(aboutPayload);
      if (aRes.ok) syncedCount++;
      else errors.push(`About: ${aRes.error}`);
    }

    // 4. Sync Section Settings & Theme only when locally pending unsynced edits exist
    const sv = current.sectionVisibility || {};
    const ts = current.themeSettings || {};
    if (sv._needsSync || ts._needsSync) {
      const sRes = await apiRequest('/api/admin/settings/', 'PUT', {
        show_hero: sv.hero !== false,
        show_about: sv.about !== false,
        show_skills: sv.skills !== false,
        show_experience: sv.experience !== false,
        show_certifications: sv.certifications !== false,
        show_projects: sv.projects !== false,
        show_contact: sv.contact !== false,
        show_footer: sv.footer !== false,
        theme_mode: ts.themeMode,
        primary_color: ts.primaryColor,
        accent_color: ts.accentColor,
        background_color: ts.backgroundColor,
        text_color: ts.textColor,
        card_color: ts.cardColor,
        border_radius: ts.borderRadius,
      });
      if (sRes.ok) {
        syncedCount++;
        setData((prev) => ({
          ...prev,
          sectionVisibility: { ...(prev.sectionVisibility || {}), _userEdited: {}, _needsSync: false },
          themeSettings: { ...(prev.themeSettings || {}), _userEdited: false, _needsSync: false },
        }));
      } else {
        errors.push(`Settings/Theme: ${sRes.error}`);
      }
    }

    // 5. Reconcile all 5 list collections (flush pending deletions + push only pending creations/updates)
    const serverKeyMap = {
      skills: serverSnapshot?.skills || [],
      experiences: serverSnapshot?.experiences || [],
      certifications: serverSnapshot?.certifications || [],
      projects: serverSnapshot?.projects || [],
      socialLinks: serverSnapshot?.social_links || [],
    };

    for (const key of Object.keys(collectionSpecs)) {
      const spec = collectionSpecs[key];
      const serverRows = serverKeyMap[key] || [];
      const serverIds = new Set(serverRows.map((row) => String(row.id)));

      // 5a. Flush pending offline deletions to server
      const pendingDeleteIds = getDeletedIds(key);
      for (const delId of pendingDeleteIds) {
        if (!isNumericId(delId)) {
          removeDeletedId(key, delId);
          continue;
        }
        if (serverSnapshot && !serverIds.has(String(delId))) {
          removeDeletedId(key, delId);
          continue;
        }
        const delRes = await apiRequest(`${spec.endpoint}${delId}/`, 'DELETE');
        if (delRes.ok || delRes.status === 404) {
          removeDeletedId(key, delId);
          syncedCount++;
        } else {
          errors.push(`Delete ${key} #${delId}: ${delRes.error}`);
        }
      }

      // 5b. Push ONLY genuinely pending local creations/updates (never re-POST items deleted elsewhere)
      const localItems = current[key] || [];
      for (const item of localItems) {
        const isPendingPush = item && (item._needsSync === true || !isNumericId(item.id));
        if (!isPendingPush) continue;

        const apiBody = spec.toApi(item);
        const itemSemantic = semanticKeys[key] ? semanticKeys[key](item) : '';
        const semanticMatch = itemSemantic
          ? serverRows.find((row) => serverSemanticKey(key, row) === itemSemantic)
          : null;

        let itemRes;
        if (isNumericId(item.id) && serverIds.has(String(item.id))) {
          itemRes = await apiRequest(`${spec.endpoint}${item.id}/`, 'PUT', apiBody);
        } else if (semanticMatch && semanticMatch.id) {
          itemRes = await apiRequest(`${spec.endpoint}${semanticMatch.id}/`, 'PUT', apiBody);
        } else {
          itemRes = await apiRequest(spec.endpoint, 'POST', apiBody);
        }

        if (itemRes.ok) {
          syncedCount++;
          const newId = itemRes.data?.id || semanticMatch?.id || item.id;
          setData((prev) => ({
            ...prev,
            [key]: (prev[key] || []).map((entry) =>
              String(entry.id) === String(item.id)
                ? { ...entry, id: newId, _needsSync: false, _userEdited: false }
                : entry
            ),
          }));
        } else {
          errors.push(`${key} (${item.title || item.platform || item.name || item.role}): ${itemRes.error}`);
        }
      }
    }

    await refreshPortfolioData(true);

    if (errors.length === 0) {
      setSyncStatus({
        state: 'connected',
        pendingCount: 0,
        lastSyncedAt: new Date().toISOString(),
        error: null,
      });
      return { ok: true, synced: true, syncedCount };
    }

    setSyncStatus((prev) => ({
      ...prev,
      state: 'error',
      error: errors[0],
    }));
    return { ok: false, synced: false, error: errors[0], syncedCount };
  }, [updateProfile, updateAbout, setData, refreshPortfolioData]);

  // ─── PUBLIC MESSAGES ───────────────────────────────────────────────────────
  const addMessage = useCallback(async (msg) => {
    return await apiRequest('/api/contact/', 'POST', msg);
  }, []);

  const markMessageRead = useCallback(async (id) => {
    setMessages((prev) => prev.map((m) => (String(m.id) === String(id) ? { ...m, is_read: true } : m)));
    if (isNumericId(id)) {
      return await apiRequest(`/api/admin/messages/${id}/`, 'PATCH', { is_read: true });
    }
    return { ok: true, synced: true };
  }, []);

  const deleteMessage = useCallback(async (id) => {
    setMessages((prev) => prev.filter((m) => String(m.id) !== String(id)));
    if (isNumericId(id)) {
      return await apiRequest(`/api/admin/messages/${id}/`, 'DELETE');
    }
    return { ok: true, synced: true };
  }, []);

  const value = {
    data,
    messages,
    loading,
    syncStatus,
    refreshPortfolioData,
    syncAllToCloud,
    fetchMessages,
    updateProfile,
    updateAbout,
    addSkill,
    updateSkill,
    deleteSkill,
    addExperience,
    updateExperience,
    deleteExperience,
    addCertification,
    updateCertification,
    deleteCertification,
    addProject,
    updateProject,
    deleteProject,
    addSocialLink,
    updateSocialLink,
    deleteSocialLink,
    toggleSection,
    updateThemeSettings,
    addMessage,
    markMessageRead,
    deleteMessage,
  };

  return <PortfolioContext.Provider value={value}>{children}</PortfolioContext.Provider>;
};

export const usePortfolio = () => {
  const ctx = useContext(PortfolioContext);
  if (!ctx) throw new Error('usePortfolio must be used within a PortfolioProvider');
  return ctx;
};
