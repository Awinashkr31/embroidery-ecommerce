import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider } from 'firebase/auth';
import { getAnalytics, isSupported } from 'firebase/analytics';
import { getMessaging, isSupported as isMessagingSupported } from 'firebase/messaging';

const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
  measurementId: import.meta.env.VITE_FIREBASE_MEASUREMENT_ID
};

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();

// Initialize Firebase Analytics (conditionally to prevent SSR/extension/offline issues)
export let analytics = null;
isSupported()
  .then((supported) => {
    if (!supported || (typeof navigator !== 'undefined' && navigator.onLine === false)) return;
    // Defer initialization to prevent blocking main thread (fixes TBT/LCP issues)
    const initAnalytics = () => {
      try {
        if (typeof navigator === 'undefined' || navigator.onLine !== false) {
          analytics = getAnalytics(app);
        }
      } catch {
        // Ignore analytics init failures when offline or blocked by adblockers
      }
    };
    if (window.requestIdleCallback) {
      window.requestIdleCallback(initAnalytics);
    } else {
      setTimeout(initAnalytics, 5000);
    }
  })
  .catch(() => {});

// Initialize Firebase Messaging conditionally
export let messaging = null;
isMessagingSupported()
  .then((supported) => {
    if (supported) {
      try {
        messaging = getMessaging(app);
      } catch {
        // Ignore messaging init failures
      }
    }
  })
  .catch(() => {});
