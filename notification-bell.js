// notification-bell.js — at the repo root (vertted/notification-bell.js)
// In-app toast + badge + FCM push registration.
// Auto-detects the portal from the URL. No per-page config needed.

import { initializeApp, getApps } from "https://www.gstatic.com/firebasejs/10.8.1/firebase-app.js";
import { getAuth, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.8.1/firebase-auth.js";
import {
  getFirestore, collection, query, where, onSnapshot,
  doc, getDoc, setDoc, updateDoc, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.8.1/firebase-firestore.js";
import {
  getMessaging, getToken, onMessage
} from "https://www.gstatic.com/firebasejs/10.8.1/firebase-messaging.js";

// ─────────────────────────────────────────────────────────────────────────
// Firebase config
// ─────────────────────────────────────────────────────────────────────────
const firebaseConfig = {
  apiKey: "AIzaSyDsL6tQHjXqTK0NTSDgb6SMS_1_ode2whQ",
  authDomain: "vertted-28f7f.firebaseapp.com",
  projectId: "vertted-28f7f",
  storageBucket: "vertted-28f7f.firebasestorage.app",
  messagingSenderId: "912377837951",
  appId: "1:912377837951:web:c5550721e51b2a3a5f824a"
};

// Reuse the app if the page already called initializeApp()
const existingApps = getApps();
const app  = existingApps.length ? existingApps[0] : initializeApp(firebaseConfig);
const auth = getAuth(app);
const db   = getFirestore(app);

// ─────────────────────────────────────────────────────────────────────────
// ⚠️ PASTE YOUR VAPID PUBLIC KEY HERE (from Firebase Console →
//    Project Settings → Cloud Messaging → Web Push certificates)
// ─────────────────────────────────────────────────────────────────────────
const VAPID_KEY = 'BNvqiWiGhMHVHB_CXem3jk4_Dy7Z2C_ysTssx1l0AAg4j4yiBQ72hKSJa6I51I31kKxPlvRu-46H00iKNqh-eE8';

// ─────────────────────────────────────────────────────────────────────────
// ⚠️ PASTE YOUR CLOUDFLARE WORKER URL + PUSH SECRET HERE
//    (both from Step 6 — you can fill these in once the worker is live;
//    push sending will be a no-op until they're set)
// ─────────────────────────────────────────────────────────────────────────
const PUSH_ENDPOINT = 'https://verrted-push.digitalpefekt.workers.dev/';
const PUSH_SECRET   = 'vertted_push_2026';

// ─────────────────────────────────────────────────────────────────────────
// Detect which portal we're in
// ─────────────────────────────────────────────────────────────────────────
function detectPortal() {
  const path = location.pathname;
  if (path.includes('/portal/admin/'))      return 'admin';
  if (path.includes('/portal/agency/'))     return 'agency';
  if (path.includes('/portal/freelancer/')) return 'freelancer';
  if (path.includes('/portal/client/'))     return 'client';
  return 'unknown';
}
const PORTAL   = detectPortal();
const IS_ADMIN = PORTAL === 'admin';

// Where this user's token lives
const TOKEN_COLLECTION =
  PORTAL === 'client'  ? 'clients'  :
  PORTAL === 'agency'  ? 'agencies' :
                          'profiles';

// ─────────────────────────────────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────────────────────────────────
const STORAGE_KEY_LAST_SEEN        = 'vert_last_seen_message_at';
const STORAGE_KEY_ADMIN_LAST_SEEN  = 'vert_admin_last_seen_at';
const TOAST_DURATION_MS            = 6000;

// ─────────────────────────────────────────────────────────────────────────
// State
// ─────────────────────────────────────────────────────────────────────────
let currentUser     = null;
let unsubThreads    = null;
let activeThreadId  = null;
let lastSeenAt      = 0;
let initialLoadDone = false;
let pushRegistered  = false;

// ─────────────────────────────────────────────────────────────────────────
// Init
// ─────────────────────────────────────────────────────────────────────────
onAuthStateChanged(auth, async (user) => {
  if (!user) { cleanup(); return; }

  currentUser     = user;
  initialLoadDone = false;

  const key    = IS_ADMIN ? STORAGE_KEY_ADMIN_LAST_SEEN : STORAGE_KEY_LAST_SEEN;
  const stored = sessionStorage.getItem(key);
  lastSeenAt   = stored ? Number(stored) : 0;

  startListener();

  // Register for push once per session
  if (!pushRegistered) {
    pushRegistered = true;
    registerForPush().catch((e) => console.warn('[push] register error:', e));
  }
});

function cleanup() {
  if (unsubThreads) unsubThreads();
  unsubThreads = null;
}

// ─────────────────────────────────────────────────────────────────────────
// Threads listener (drives the toast + badge)
// ─────────────────────────────────────────────────────────────────────────
function startListener() {
  cleanup();

  const q = IS_ADMIN
    ? query(collection(db, 'threads'))
    : query(
        collection(db, 'threads'),
        where('participants', 'array-contains', currentUser.uid)
      );

  unsubThreads = onSnapshot(q, async (snap) => {
    let totalUnread  = 0;
    let newestThread = null;

    snap.forEach(d => {
      const data   = d.data();
      const unread = data.unreadBy?.[currentUser.uid] || 0;
      totalUnread += unread;

      const t = data.lastMessageAt?.seconds || 0;
      if (!newestThread || t > (newestThread.lastMessageAt?.seconds || 0)) {
        newestThread = { id: d.id, ...data };
      }
    });

    updateInboxBadge(totalUnread);

    // Skip toasts on the very first snapshot
    if (!initialLoadDone) {
      initialLoadDone = true;
      if (newestThread?.lastMessageAt?.seconds) {
        lastSeenAt = newestThread.lastMessageAt.seconds * 1000;
        persistLastSeen();
      }
      return;
    }

    if (!newestThread) return;

    const newestAtMs = (newestThread.lastMessageAt?.seconds || 0) * 1000;
    if (newestAtMs <= lastSeenAt) return;                 // nothing new
    if (newestThread.id === activeThreadId) {             // open thread, suppress
      lastSeenAt = newestAtMs;
      persistLastSeen();
      return;
    }
    if (newestThread.lastMessageSenderUid === currentUser.uid) return; // we sent it

    lastSeenAt = newestAtMs;
    persistLastSeen();

    const { title, body } = await buildToastContent(newestThread);

    showToast({
      title,
      body,
      threadId: newestThread.id,
      avatarUrl: newestThread.lastMessageSenderAvatar || ''
    });
  }, (err) => {
    console.warn('[notifications] threads listener error:', err.message);
  });
}

function persistLastSeen() {
  const key = IS_ADMIN ? STORAGE_KEY_ADMIN_LAST_SEEN : STORAGE_KEY_LAST_SEEN;
  sessionStorage.setItem(key, String(lastSeenAt));
}

async function buildToastContent(thread) {
  const senderUid  = thread.lastMessageSenderUid;
  const senderName = thread.lastMessageSenderName || (await resolveName(senderUid)) || 'Someone';
  const preview    = truncate(thread.lastMessage || 'Sent you a message', 90);

  if (IS_ADMIN) {
    const participants = thread.participants || [];
    if (participants.length === 2) {
      const names = await Promise.all(participants.map(uid => resolveName(uid)));
      const label = names.filter(Boolean).join(' ↔ ') || 'a conversation';
      return { title: `New message in ${label}`, body: `${senderName}: ${preview}` };
    }
    return { title: 'New message in a conversation', body: `${senderName}: ${preview}` };
  }

  return { title: `New message from ${senderName}`, body: preview };
}

// ─────────────────────────────────────────────────────────────────────────
// Badge
// ─────────────────────────────────────────────────────────────────────────
function updateInboxBadge(count) {
  const badge = document.getElementById('navMsgBadge');
  if (!badge) return;
  badge.textContent   = count > 99 ? '99+' : String(count);
  badge.style.display = count > 0 ? 'inline-block' : 'none';
}

// ─────────────────────────────────────────────────────────────────────────
// Toast
// ─────────────────────────────────────────────────────────────────────────
function showToast({ title, body, threadId, avatarUrl }) {
  let container = document.getElementById('inAppNotifContainer');
  if (!container) {
    container = document.createElement('div');
    container.id = 'inAppNotifContainer';
    container.style.cssText = `
      position: fixed; bottom: 24px; right: 24px; z-index: 10000;
      display: flex; flex-direction: column; gap: 10px;
      pointer-events: none; max-width: calc(100vw - 48px);
    `;
    document.body.appendChild(container);
  }

  const toast = document.createElement('div');
  toast.style.cssText = `
    pointer-events: auto; background: #fff;
    border: 1px solid #e5e3df; border-left: 4px solid #f26b21;
    border-radius: 14px; padding: 14px 16px;
    min-width: 280px; max-width: 360px;
    box-shadow: 0 12px 32px rgba(0,0,0,.12);
    display: flex; gap: 12px; align-items: flex-start;
    cursor: pointer; transform: translateX(120%);
    transition: transform .25s cubic-bezier(.2,.8,.3,1), opacity .25s;
    opacity: 0;
  `;

  const avatar = document.createElement('div');
  avatar.style.cssText = `
    width: 40px; height: 40px; border-radius: 50%;
    background: #fdf2e8; color: #f26b21;
    display: flex; align-items: center; justify-content: center;
    font-weight: 700; font-size: .95rem; flex-shrink: 0; overflow: hidden;
  `;
  if (avatarUrl) {
    avatar.innerHTML = `<img src="${escapeHtml(avatarUrl)}" style="width:100%;height:100%;object-fit:cover;" onerror="this.style.display='none'">`;
  } else {
    avatar.textContent = (title || 'U').replace(/^New message (from|in) /, '').trim().charAt(0).toUpperCase() || 'U';
  }

  const content = document.createElement('div');
  content.style.cssText = `flex: 1; min-width: 0;`;
  content.innerHTML = `
    <div style="font-weight:700;color:#1e2b4f;font-size:.85rem;margin-bottom:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
      ${escapeHtml(title)}
    </div>
    <div style="font-size:.8rem;color:#5e5e6b;line-height:1.45;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;">
      ${escapeHtml(body)}
    </div>
  `;

  const closeBtn = document.createElement('button');
  closeBtn.style.cssText = `
    background: transparent; border: 0; color: #a5a2b0;
    font-size: 1rem; padding: 0 2px; cursor: pointer;
    align-self: flex-start; flex-shrink: 0;
  `;
  closeBtn.innerHTML = '&times;';
  closeBtn.setAttribute('aria-label', 'Dismiss');
  closeBtn.addEventListener('click', (e) => { e.stopPropagation(); dismissToast(toast); });

  toast.appendChild(avatar);
  toast.appendChild(content);
  toast.appendChild(closeBtn);

  toast.addEventListener('click', () => {
    dismissToast(toast);
    if (!threadId) return;
    const onInbox = /\/inbox\.html?$/.test(location.pathname);
    if (onInbox && typeof window.__openThread === 'function') {
      window.__openThread(threadId);
    } else {
      window.location.href = `inbox.html?thread=${encodeURIComponent(threadId)}`;
    }
  });

  container.appendChild(toast);
  requestAnimationFrame(() => {
    toast.style.transform = 'translateX(0)';
    toast.style.opacity = '1';
  });
  setTimeout(() => dismissToast(toast), TOAST_DURATION_MS);

  while (container.children.length > 3) {
    container.removeChild(container.firstChild);
  }
}

function dismissToast(el) {
  el.style.transform = 'translateX(120%)';
  el.style.opacity = '0';
  setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 300);
}

// ─────────────────────────────────────────────────────────────────────────
// Push registration
// ─────────────────────────────────────────────────────────────────────────
async function registerForPush() {
  if (!VAPID_KEY || VAPID_KEY.startsWith('PASTE_')) {
    console.info('[push] VAPID_KEY not set yet — skipping registration');
    return;
  }
  if (!('Notification' in window))     return;
  if (!('serviceWorker' in navigator)) return;

  if (Notification.permission === 'denied') {
    console.info('[push] notifications denied by user');
    return;
  }

  const permission = Notification.permission === 'granted'
    ? 'granted'
    : await Notification.requestPermission();

  if (permission !== 'granted') {
    console.info('[push] permission not granted');
    return;
  }

  // Register the service worker from the site root
  let registration;
  try {
    registration = await navigator.serviceWorker.register('/vertted/firebase-messaging-sw.js', { scope: '/vertted/' });
    await navigator.serviceWorker.ready;
  } catch (e) {
    // If deployed to a custom domain (vertted.com), the worker lives at /firebase-messaging-sw.js
    // Retry with the un-prefixed path.
    try {
      registration = await navigator.serviceWorker.register('/firebase-messaging-sw.js', { scope: '/' });
      await navigator.serviceWorker.ready;
    } catch (e2) {
      console.warn('[push] service worker registration failed:', e2.message);
      return;
    }
  }

  // Get the FCM token
  const messaging = getMessaging(app);
  let token;
  try {
    token = await getToken(messaging, {
      vapidKey: VAPID_KEY,
      serviceWorkerRegistration: registration
    });
  } catch (e) {
    console.warn('[push] getToken failed:', e.message);
    return;
  }

  if (!token) {
    console.warn('[push] no token returned');
    return;
  }

  // Save the token to the user's doc
  try {
    await setDoc(doc(db, TOKEN_COLLECTION, currentUser.uid), {
      fcmToken: token,
      fcmUpdatedAt: serverTimestamp()
    }, { merge: true });
    console.log('[push] registered token in', TOKEN_COLLECTION, 'for', currentUser.uid);
  } catch (e) {
    console.warn('[push] could not save token:', e.message);
    return;
  }

  // Foreground messages (tab focused) — we already show an in-app toast
  // via the Firestore listener, so this is just diagnostics.
  onMessage(messaging, (payload) => {
    console.log('[push] foreground message:', payload);
  });
}

// ─────────────────────────────────────────────────────────────────────────
// Push dispatcher — call this from any inbox page:
//   window.__sendPush({ toUid, title, body, threadId, portal })
// ─────────────────────────────────────────────────────────────────────────
window.__sendPush = async function ({ toUid, title, body, threadId, portal }) {
  if (!PUSH_ENDPOINT || !PUSH_SECRET) {
    // Not configured yet — silently skip
    return;
  }
  if (!toUid || !title) return;

  try {
    // Look up the recipient's token in whichever collection they live in
    const collections = ['profiles', 'clients', 'agencies'];
    let token  = null;
    let target = portal || 'client';

    for (const coll of collections) {
      const snap = await getDoc(doc(db, coll, toUid));
      if (snap.exists() && snap.data().fcmToken) {
        token  = snap.data().fcmToken;
        target = coll === 'clients'  ? 'client'
               : coll === 'agencies' ? 'agency'
               :                       'freelancer';
        break;
      }
    }
    if (!token) {
      console.log('[push] no token found for', toUid, '— recipient has not registered for push');
      return;
    }

    const res = await fetch(PUSH_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Push-Secret': PUSH_SECRET
      },
      body: JSON.stringify({ token, title, body, threadId: threadId || '', portal: target })
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.warn('[push] worker returned', res.status, errText);
    } else {
      console.log('[push] sent OK', await res.json().catch(() => ({})));
    }
  } catch (e) {
    // Best-effort — never break the message send
    console.warn('[push] dispatch skipped:', e.message);
  }
};

// ─────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────
async function resolveName(uid) {
  if (!uid) return null;
  try {
    const p = await getDoc(doc(db, 'profiles', uid));
    if (p.exists()) {
      const d = p.data();
      const n = d.displayName || d.fullName || d.name || d.agencyName;
      if (n) return n;
    }
  } catch {}
  try {
    const c = await getDoc(doc(db, 'clients', uid));
    if (c.exists()) {
      const d = c.data();
      const n = d.displayName || d.fullName || d.name || d.companyName;
      if (n) return n;
    }
  } catch {}
  try {
    const a = await getDoc(doc(db, 'agencies', uid));
    if (a.exists()) {
      const d = a.data();
      const n = d.agencyName || d.displayName || d.name;
      if (n) return n;
    }
  } catch {}
  return null;
}

function truncate(str, max) {
  if (!str) return '';
  return str.length > max ? str.slice(0, max - 1) + '…' : str;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

// ─────────────────────────────────────────────────────────────────────────
// Public API (already used by inbox pages)
// ─────────────────────────────────────────────────────────────────────────
window.__setActiveThread = function (threadId) {
  activeThreadId = threadId || null;
};
window.__openThread = window.__openThread || null;