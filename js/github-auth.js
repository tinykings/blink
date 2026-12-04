import { FEED_REPOSITORY, LOCAL_DEV } from './config.js';

const OAUTH_APP = 'blink';
const GIST_FILENAME = 'blink-data.json';
const API_BASE = 'https://api.github.com';
const TOKEN_KEY = `${OAUTH_APP}:github-token`;
const GIST_KEY = `${OAUTH_APP}:gist-id`;
const LOGIN_KEY = `${OAUTH_APP}:github-login`;
const DEFAULT_FEED_REPOSITORY = 'tinykings/blink';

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
    if (response.status === 204) return;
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

export async function dispatchFeedRefresh() {
    const { token } = getGitHubConfig();
    if (!token) throw new Error('Connect a GitHub token to refresh feeds.');
    await githubRequest(`/repos/${getFeedRepository()}/actions/workflows/main.yml/dispatches`, token, {
        method: 'POST',
        body: JSON.stringify({ ref: 'main' })
    });
}

export { GIST_FILENAME };
