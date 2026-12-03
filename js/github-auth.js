import { FEED_REPOSITORY, LOCAL_DEV } from './config.js';

const OAUTH_APP = 'blink';
const GIST_FILENAME = 'blink-data.json';
const API_BASE = 'https://api.github.com';
const TOKEN_KEY = `${OAUTH_APP}:github-token`;
const GIST_KEY = `${OAUTH_APP}:gist-id`;
const LOGIN_KEY = `${OAUTH_APP}:github-login`;
const DEFAULT_FEED_REPOSITORY = 'tinykings/blink';
const FEED_WORKFLOW = 'main.yml';
const WORKFLOW_TIMEOUT_MS = 10 * 60 * 1000;
const WORKFLOW_POLL_MS = 3000;

function githubHeaders(token) {
    return {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
    };
}

async function githubRequest(path, token, options = {}) {
    const response = await fetch(`${API_BASE}${path}`, {
        ...options,
        headers: {
            ...githubHeaders(token),
            ...(options.body ? { 'Content-Type': 'application/json' } : {}),
            ...options.headers
        }
    });
    if (!response.ok) {
        let message = `GitHub request failed: ${response.status}`;
        try {
            const body = await response.json();
            if (body.message) message = body.message;
        } catch { /* Keep status message. */ }
        throw new Error(message);
    }
    return response.json();
}

/**
 * Validate credentials, then persist gist ID and token in localStorage.
 * @param {string} gistId
 * @param {string} token
 */
export async function saveGitHubCredentials(gistId, token) {
    const trimmedGistId = gistId.trim();
    const trimmedToken = token.trim();
    if (!trimmedGistId || !trimmedToken) {
        throw new Error('Gist ID and GitHub token are required.');
    }

    const gist = await githubRequest(`/gists/${trimmedGistId}`, trimmedToken);
    if (!gist.files?.[GIST_FILENAME]) {
        throw new Error(`Gist must include a file named ${GIST_FILENAME}.`);
    }

    let login = '';
    try {
        const user = await githubRequest('/user', trimmedToken);
        login = user.login || '';
    } catch { /* Login is optional for sync. */ }

    localStorage.setItem(TOKEN_KEY, trimmedToken);
    localStorage.setItem(GIST_KEY, trimmedGistId);
    if (login) localStorage.setItem(LOGIN_KEY, login);
    else localStorage.removeItem(LOGIN_KEY);
    return { login, gistId: trimmedGistId };
}

export function disconnectGitHub() {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(GIST_KEY);
    localStorage.removeItem(LOGIN_KEY);
}

export function getGitHubConfig() {
    return {
        token: localStorage.getItem(TOKEN_KEY),
        gistId: localStorage.getItem(GIST_KEY),
        login: localStorage.getItem(LOGIN_KEY)
    };
}

export function getGitHubLogin() {
    return getGitHubConfig().login;
}

function feedRepository() {
    return FEED_REPOSITORY && FEED_REPOSITORY !== '__FEED_REPOSITORY__'
        ? FEED_REPOSITORY
        : DEFAULT_FEED_REPOSITORY;
}

export function isLocalDevelopment() {
    return LOCAL_DEV;
}

export function getFeedRepository() {
    return feedRepository();
}

function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function actionsRequest(path, token, options = {}) {
    const response = await fetch(`${API_BASE}/repos/${feedRepository()}${path}`, {
        ...options,
        headers: {
            ...githubHeaders(token),
            ...(options.body ? { 'Content-Type': 'application/json' } : {}),
            ...options.headers
        }
    });
    if (!response.ok) {
        let message = `GitHub Actions request failed: ${response.status}`;
        try {
            const body = await response.json();
            if (body.message) message = body.message;
        } catch { /* Keep status message. */ }
        if (response.status === 401 || response.status === 403 || response.status === 404) {
            message = 'GitHub token lacks Actions access for this repository. Use a token with repo scope.';
        }
        throw new Error(message);
    }
    if (response.status === 204) return null;
    return response.json();
}

/**
 * Trigger the feed workflow and wait for it to finish.
 * @param {(message: string) => void} onProgress - Reports status while the workflow runs.
 * @returns {Promise<Object|null>} The completed workflow run, or null in local development.
 */
export async function refreshFeeds(onProgress = () => {}) {
    if (LOCAL_DEV) {
        onProgress('Local feeds refresh when scripts/fetch_feeds.py runs.');
        return null;
    }
    const { token } = getGitHubConfig();
    if (!token) throw new Error('Save a GitHub token before refreshing feeds.');

    const dispatchedAt = Date.now();
    onProgress('Starting feed refresh...');
    await actionsRequest(`/actions/workflows/${FEED_WORKFLOW}/dispatches`, token, {
        method: 'POST',
        body: JSON.stringify({ ref: 'main' })
    });

    const deadline = dispatchedAt + WORKFLOW_TIMEOUT_MS;
    let runId = null;
    let lastState = '';
    let requestFailures = 0;

    while (Date.now() < deadline) {
        await wait(WORKFLOW_POLL_MS);
        try {
            const data = await actionsRequest(`/actions/workflows/${FEED_WORKFLOW}/runs?event=workflow_dispatch&branch=main&per_page=10`, token);
            requestFailures = 0;
            const run = runId
                ? data.workflow_runs.find(candidate => candidate.id === runId)
                : data.workflow_runs.find(candidate => new Date(candidate.created_at).getTime() >= dispatchedAt - 5000);
            if (!run) {
                if (lastState !== 'waiting') {
                    onProgress('Waiting for GitHub Actions...');
                    lastState = 'waiting';
                }
                continue;
            }
            runId = run.id;
            if (run.status === 'completed') {
                if (run.conclusion !== 'success') {
                    throw new Error(`Feed refresh ${run.conclusion || 'failed'}. Open GitHub Actions for details.`);
                }
                onProgress('Feeds refreshed. Reloading...');
                return run;
            }
            const state = run.status === 'queued' ? 'queued' : 'running';
            if (state !== lastState) {
                onProgress(state === 'queued' ? 'Feed refresh queued...' : 'Fetching RSS feeds...');
                lastState = state;
            }
        } catch (error) {
            if (error.message.startsWith('Feed refresh ')) throw error;
            requestFailures += 1;
            if (requestFailures >= 3) throw error;
        }
    }
    throw new Error('Feed refresh timed out. Check GitHub Actions for status.');
}

export { GIST_FILENAME };