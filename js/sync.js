// GitHub Gist synchronization module

import { getRetentionDays, getTimeOrZero, sanitizeItemForStorage } from './storage.js';
import { mergeFeedItems } from './feed-state.js';
import { GIST_FILENAME, getGitHubConfig, isLocalDevelopment } from './github-auth.js';

const API_BASE = 'https://api.github.com/gists';
let pushTimeout = null;
const DEBOUNCE_MS = 1000;
const LOCAL_META_KEY = 'blink:local-meta';

let pendingPush = false;
let lastETag = null;
let saveQueue = Promise.resolve();

let meta = null;

/**
 * Get Gist sync configuration from localStorage
 * @returns {{gistId: string|null, token: string|null}}
 */
function getConfig() {
    return getGitHubConfig();
}

/**
 * Get current metadata (in-memory only)
 * @returns {Object} The metadata object
 */
export function getLocal() {
    return meta || { items: [], updated_at: null };
}

/**
 * Update metadata in memory
 * @param {Object} obj - The metadata object to store
 */
export function setLocal(obj) {
    meta = obj;
}

/**
 * Get metadata for UI to use
 * @returns {Object} Metadata for UI display
 */
export function getMeta() {
    return meta || { items: [], updated_at: null };
}

/**
 * Fetch remote metadata from GitHub Gist
 * @returns {Promise<Object|null>} The remote metadata or null (null also on 304)
 */
async function fetchRemote() {
    if (isLocalDevelopment()) {
        try {
            return JSON.parse(localStorage.getItem(LOCAL_META_KEY)) || { items: [], updated_at: null };
        } catch {
            return { items: [], updated_at: null };
        }
    }
    const { gistId, token } = getConfig();
    if (!gistId || !token) return null;
    const headers = { Authorization: `token ${token}`, Accept: 'application/vnd.github+json' };
    if (lastETag) headers['If-None-Match'] = lastETag;
    const res = await fetch(`${API_BASE}/${gistId}`, { headers });
    if (res.status === 304) return null;
    if (!res.ok) throw new Error(`Gist fetch failed: ${res.status}`);
    const etag = res.headers.get('ETag');
    if (etag) lastETag = etag;
    const data = await res.json();
    const file = data.files && data.files[GIST_FILENAME];
    if (!file) throw new Error('Gist data missing; refusing to overwrite it.');
    let content = file.content;
    if (file.truncated) {
        const rawUrl = new URL(file.raw_url);
        if (rawUrl.protocol !== 'https:' || rawUrl.hostname !== 'gist.githubusercontent.com') {
            throw new Error('Invalid Gist download URL');
        }
        // Secret Gists have public raw URLs. Do not send the GitHub token here.
        const raw = await fetch(rawUrl.href, { cache: 'no-store', credentials: 'omit' });
        if (!raw.ok) throw new Error(`Gist download failed: ${raw.status}`);
        content = await raw.text();
    }
    if (!content) throw new Error('Gist data missing; refusing to overwrite it.');
    try {
        const remoteData = JSON.parse(content);
        if (!Array.isArray(remoteData.items)) throw new Error('Invalid Gist items');
        remoteData.updated_at = data.updated_at;
        return remoteData;
    } catch { throw new Error('Invalid Gist data; refusing to overwrite it.'); }
}

/**
 * Push metadata to GitHub Gist
 * @param {Object} obj - The metadata to push
 */
async function pushRemote(obj) {
    const localDev = isLocalDevelopment();
    const { gistId, token } = getConfig();
    if (!localDev && (!gistId || !token)) throw new Error('GitHub connection missing');

    const now = Date.now();
    const retentionDays = getRetentionDays();
    const retentionMs = retentionDays * 24 * 60 * 60 * 1000;

    const filteredItems = (obj.items || []).filter(item => {
        // Keep tracked read markers so an older tab cannot restore read backlog.
        if (item.tracked || item.starred) return true;
        const readChangeTime = getTimeOrZero(item.read_changed_at);
        if (readChangeTime && (now - readChangeTime) <= retentionMs) return true;
        const starChangeTime = getTimeOrZero(item.starred_changed_at || item.starredChangedAt);
        if (starChangeTime && (now - starChangeTime) <= retentionMs) return true;
        const itemDate = getTimeOrZero(item.date);
        return itemDate && (now - itemDate) <= retentionMs;
    }).map(sanitizeItemForStorage).filter(Boolean);

    const payloadData = {
        ...obj,
        items: filteredItems
    };
    delete payloadData.updated_at;
    delete payloadData.seenItems;

    if (localDev) {
        localStorage.setItem(LOCAL_META_KEY, JSON.stringify(payloadData));
        return;
    }

    const payload = { files: { [GIST_FILENAME]: { content: JSON.stringify(payloadData, null, 2) } } };
    const res = await fetch(`${API_BASE}/${gistId}`, {
        method: 'PATCH',
        headers: { Authorization: `token ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    });
    if (!res.ok) {
        throw new Error(`Gist push failed: ${res.status}`);
    }
    const data = await res.json();
    const etag = res.headers.get('ETag');
    if (etag) lastETag = etag;
}

/**
 * Force an immediate push to remote
 * @returns {Promise<void>}
 */
export async function upload() {
    if (pushTimeout) clearTimeout(pushTimeout);
    const save = async () => {
        try {
            lastETag = null;
            const remote = await fetchRemote();
            const merged = merge(getLocal(), remote);
            setLocal(merged);
            await pushRemote(merged);
            pendingPush = false;
            dispatchSyncEvent('success', 'Synced');
        } catch (error) {
            pendingPush = true;
            throw error;
        }
    };
    saveQueue = saveQueue.catch(() => {}).then(save);
    return saveQueue;
}

/**
 * Merge local and remote metadata
 * @param {Object} localObj - Local metadata
 * @param {Object} remoteObj - Remote metadata
 * @returns {Object} Merged metadata
 */
function merge(localObj, remoteObj) {
    if (!remoteObj || !remoteObj.items) return localObj || { items: [], updated_at: null };
    if (!localObj || !localObj.items) return remoteObj;

    const mergedById = new Map();
    const now = Date.now();
    const retentionMs = getRetentionDays() * 24 * 60 * 60 * 1000;

    // Process remote items first
    for (const item of (remoteObj.items || [])) {
        if (item && item.id) {
            mergedById.set(item.id, { ...item });
        }
    }

    // Merge local items
    for (const item of (localObj.items || [])) {
        if (!item || !item.id) continue;
        const existing = mergedById.get(item.id);
        if (existing) {
            existing.tracked = !!(existing.tracked || item.tracked);
            const localSnapshot = mergeFeedItems([item.feed_item])[0];
            const localPublished = getTimeOrZero(localSnapshot?.published);
            const remotePublished = getTimeOrZero(existing.feed_item?.published);
            if (localSnapshot && (!existing.feed_item || localPublished > remotePublished ||
                (localPublished === remotePublished && getTimeOrZero(item.feed_item_updated_at) > getTimeOrZero(existing.feed_item_updated_at)))) {
                existing.feed_item = localSnapshot;
                existing.feed_item_updated_at = item.feed_item_updated_at;
            }
            const localReadTime = getTimeOrZero(item.read_changed_at);
            const remoteReadTime = getTimeOrZero(existing.read_changed_at);
            if (localReadTime > remoteReadTime) {
                existing.seen = !!item.seen;
                existing.published = item.published;
                existing.published_is_approximate = !!item.published_is_approximate;
                existing.read_changed_at = item.read_changed_at;
            } else if (!localReadTime && !remoteReadTime) {
                // Legacy records have no explicit unread action.
                if (item.seen && (!existing.seen || getTimeOrZero(item.published) > getTimeOrZero(existing.published))) {
                    existing.published = item.published;
                    existing.published_is_approximate = !!item.published_is_approximate;
                }
                existing.seen = !!(existing.seen || item.seen);
            }

            const existingStarChangedAt = existing.starred_changed_at || existing.starredChangedAt;
            const itemStarChangedAt = item.starred_changed_at || item.starredChangedAt;
            const existingStarTime = getTimeOrZero(existingStarChangedAt);
            const itemStarTime = getTimeOrZero(itemStarChangedAt);

            if (existingStarTime === 0 && itemStarTime === 0) {
                existing.starred = !!existing.starred;
                existing.starred_changed_at = existing.date || new Date().toISOString();
            } else if (itemStarTime >= existingStarTime) {
                existing.starred = !!item.starred;
                existing.starred_changed_at = itemStarChangedAt || item.date || new Date().toISOString();
            } else {
                existing.starred = !!existing.starred;
                existing.starred_changed_at = existingStarChangedAt || existing.date || new Date().toISOString();
            }

            if (!existing.title && item.title) existing.title = item.title;
            if (!existing.url && item.url) existing.url = item.url;
            if (!existing.link && item.link) existing.link = item.link;
            if (!existing.read_changed_at && !existing.published && item.published) existing.published = item.published;
            if (!existing.thumbnail && item.thumbnail) existing.thumbnail = item.thumbnail;
            if (!existing.video_id && item.video_id) existing.video_id = item.video_id;
            if (!existing.feed_title && item.feed_title) existing.feed_title = item.feed_title;
            if (item.date && existing.date) {
                const itemTime = new Date(item.date).getTime();
                const existingTime = new Date(existing.date).getTime();
                if (itemTime < existingTime) existing.date = item.date;
            } else if (item.date && !existing.date) {
                existing.date = item.date;
            }
        } else {
            // Item only exists locally
            if (item.tracked || item.starred) {
                mergedById.set(item.id, { ...item });
            } else {
                const localChangeTime = Math.max(getTimeOrZero(item.read_changed_at), getTimeOrZero(item.starred_changed_at || item.starredChangedAt || item.date || item.published));
                const isOld = (now - localChangeTime) > (retentionMs * 1.5);

                if (!isOld) {
                    mergedById.set(item.id, { ...item });
                }
            }
        }
    }

    const localTime = localObj.updated_at ? new Date(localObj.updated_at).getTime() : 0;
    const remoteTime = remoteObj.updated_at ? new Date(remoteObj.updated_at).getTime() : 0;
    const updated_at = remoteTime > localTime ? remoteObj.updated_at : localObj.updated_at;

    return { items: Array.from(mergedById.values()), updated_at };
}

/**
 * Schedule a push to remote with debouncing
 */
function schedulePush() {
    if (pushTimeout) clearTimeout(pushTimeout);
    pushTimeout = setTimeout(async () => {
        try {
            await upload();
        } catch (e) {
            console.warn('Failed pushing to gist:', e);
            pendingPush = true;
            dispatchSyncEvent('error', 'Sync push failed');
        }
    }, DEBOUNCE_MS);
}

function dispatchSyncEvent(type, message) {
    window.dispatchEvent(new CustomEvent('blink-sync', { detail: { type, message } }));
}

async function refreshState() {
    if (!meta) return;
    try {
        if (pendingPush) await upload();
        else await pull();
    } catch (error) {
        dispatchSyncEvent('error', 'Sync failed');
    }
}
window.addEventListener('online', refreshState);

/**
 * Sync on application startup - fetch from gist as source of truth
 * @returns {Promise<boolean>} Whether sync was successful
 */
export async function syncOnStartup() {
    if (isLocalDevelopment()) {
        meta = await fetchRemote();
        dispatchSyncEvent('success', 'Local');
        return true;
    }
    const cfg = getConfig();
    if (!cfg.gistId || !cfg.token) return false;
    try {
        lastETag = null;
        const remote = await fetchRemote();
        if (remote) {
            meta = remote;
            dispatchSyncEvent('success', 'Synced');
            return true;
        } else {
            meta = { items: [], updated_at: null };
            dispatchSyncEvent('success', 'Up to date');
            return true;
        }
    } catch (e) {
        console.warn('Sync on startup failed:', e);
        dispatchSyncEvent('error', 'Gist unreachable');
        return false;
    }
}

/**
 * Schedule a push to remote soon
 */
export function pushSoon() {
    pendingPush = true;
    schedulePush();
}

/**
 * Pull from remote and update in-memory
 * @returns {Promise<boolean>} Whether pull was successful
 */
export async function pull() {
    if (isLocalDevelopment()) {
        meta = merge(getLocal(), await fetchRemote());
        dispatchSyncEvent('success', 'Local');
        return true;
    }
    const cfg = getConfig();
    if (!cfg.gistId || !cfg.token) return false;
    lastETag = null;
    const remote = await fetchRemote();
    if (remote) {
        meta = merge(getLocal(), remote);
        dispatchSyncEvent('success', 'Synced');
        return true;
    }
    return false;
}

// Export sync object for compatibility
export const gistSync = {
    getLocal,
    setLocal,
    getMeta,
    syncOnStartup,
    hasPendingChanges: () => pendingPush,
    pushSoon,
    pull
};
