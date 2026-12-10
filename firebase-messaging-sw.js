// firebase-messaging-sw.js — must live at the site root
importScripts('https://www.gstatic.com/firebasejs/10.8.1/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.8.1/firebase-messaging-compat.js');

firebase.initializeApp({
  apiKey: "AIzaSyDsL6tQHjXqTK0NTSDgb6SMS_1_ode2whQ",
  authDomain: "vertted-28f7f.firebaseapp.com",
  projectId: "vertted-28f7f",
  storageBucket: "vertted-28f7f.firebasestorage.app",
  messagingSenderId: "912377837951",
  appId: "1:912377837951:web:c5550721e51b2a3a5f824a"
});

const messaging = firebase.messaging();

messaging.onBackgroundMessage((payload) => {
  const n = payload.notification || {};
  const data = payload.data || {};
  self.registration.showNotification(n.title || 'New message on Vertted', {
    body: n.body || 'You have a new message.',
    icon: '/vertted/image/vertted-logo.png',
    badge: '/vertted/image/vertted-logo.png',
    data: { threadId: data.threadId || '' }
  });
});

// Click handler — opens the right inbox thread
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const threadId = event.notification.data?.threadId || '';
  const url = threadId
    ? `/vertted/portal/client/inbox.html?thread=${threadId}`
    : `/vertted/portal/client/inbox.html`;
  event.waitUntil(clients.openWindow(url));
});