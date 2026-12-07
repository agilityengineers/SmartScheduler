// Background service worker for SmartScheduler browser extension
// Handles auth state management and acts as API proxy for content scripts

import type { ExtensionMessage, AuthState, User } from '../shared/types';
import { createClerkClient } from '@clerk/chrome-extension/client';
import type { Clerk } from '@clerk/clerk-js/no-rhc';
import { getCurrentUser, getBookingLinks, resolveBaseUrl, setTokenProvider } from '../shared/api-client';

// Clerk, sharing the web app's session (sync host). Both values are set at
// build time; see browser-extension/.env.example.
const CLERK_PUBLISHABLE_KEY = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string | undefined;
const CLERK_SYNC_HOST = import.meta.env.VITE_CLERK_SYNC_HOST as string | undefined;

let clerkPromise: Promise<Clerk> | null = null;
function getClerk() {
  if (!CLERK_PUBLISHABLE_KEY) throw new Error('VITE_CLERK_PUBLISHABLE_KEY was not set when the extension was built');
  if (!clerkPromise) {
    clerkPromise = createClerkClient({ publishableKey: CLERK_PUBLISHABLE_KEY, syncHost: CLERK_SYNC_HOST, background: true });
  }
  return clerkPromise;
}

setTokenProvider(async () => {
  const clerk = await getClerk();
  return clerk.session ? await clerk.session.getToken() : null;
});

let cachedAuthState: AuthState = {
  isAuthenticated: false,
  user: null,
  baseUrl: 'https://smart-scheduler.ai',
};

// Check auth state on extension load
async function refreshAuthState(): Promise<AuthState> {
  const baseUrl = await resolveBaseUrl();
  try {
    const user = await getCurrentUser();
    cachedAuthState = {
      isAuthenticated: user !== null,
      user,
      baseUrl,
    };
  } catch {
    cachedAuthState = {
      isAuthenticated: false,
      user: null,
      baseUrl,
    };
  }

  // Update badge to indicate auth status
  const badgeText = cachedAuthState.isAuthenticated ? '' : '!';
  const badgeColor = cachedAuthState.isAuthenticated ? '#22c55e' : '#ef4444';
  chrome.action.setBadgeText({ text: badgeText });
  chrome.action.setBadgeBackgroundColor({ color: badgeColor });

  return cachedAuthState;
}

// Message handler for popup and content scripts
chrome.runtime.onMessage.addListener(
  (message: ExtensionMessage, _sender, sendResponse) => {
    handleMessage(message).then(sendResponse);
    return true; // Keep message channel open for async response
  },
);

async function handleMessage(message: ExtensionMessage): Promise<unknown> {
  switch (message.type) {
    case 'GET_AUTH_STATE':
      return await refreshAuthState();

    case 'OPEN_SIGN_IN': {
      // Sign-in happens on the website (Clerk's own screens, with two-factor
      // and passkeys); the extension picks the session up via sync host.
      const baseUrl = await resolveBaseUrl();
      await chrome.tabs.create({ url: `${baseUrl}/sign-in` });
      return { success: true };
    }

    case 'LOGOUT': {
      try {
        const clerk = await getClerk();
        await clerk.signOut();
      } catch {
        // Already signed out, or Clerk unreachable: show signed-out either way.
      }
      const baseUrl = await resolveBaseUrl();
      cachedAuthState = { isAuthenticated: false, user: null, baseUrl };
      chrome.action.setBadgeText({ text: '!' });
      chrome.action.setBadgeBackgroundColor({ color: '#ef4444' });
      return { success: true };
    }

    case 'GET_BOOKING_LINKS': {
      try {
        const links = await getBookingLinks();
        return { links };
      } catch (err) {
        return {
          links: [],
          error: err instanceof Error ? err.message : 'Failed to load booking links',
        };
      }
    }

    case 'OPEN_BOOKING_MODAL': {
      // Send message to the active tab's content script to open modal
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.id) {
        chrome.tabs.sendMessage(tab.id, {
          type: 'OPEN_BOOKING_MODAL',
          payload: message.payload,
        });
      }
      return { success: true };
    }

    case 'COPY_LINK': {
      // Popup handles clipboard writes directly via navigator.clipboard
      return { success: true };
    }

    default:
      return { error: 'Unknown message type' };
  }
}

// Refresh auth state when extension is installed or browser starts
chrome.runtime.onInstalled.addListener(() => {
  refreshAuthState();
});

chrome.runtime.onStartup.addListener(() => {
  refreshAuthState();
});

// Periodic auth check (every 5 minutes)
chrome.alarms.create('auth-check', { periodInMinutes: 5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'auth-check') {
    refreshAuthState();
  }
});
